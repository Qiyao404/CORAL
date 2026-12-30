import type { ToolEffects } from '../tools/types.js';

/**
 * 「结果未知」的调用（B5，2026-12-30）
 *
 * 一次工具调用发出去之后，进程没了 / 任务被取消了——它到底做没做成？既不是"失败"（可能已经写盘、已经发出请求），
 * 也不是"完成"（没人拿到结果）。事件流里它只是一条没有下文的 tool.call_started；而续接历史时的清理会把这组残缺调用
 * 整组删掉，模型续跑时根本不知道有过这么一回，可能原样再做一遍。
 *
 * 这里的三个纯函数不碰库、不碰时钟：
 *  · findUnresolvedToolCalls — 从事件流里配对出"有开始无结果"的调用；
 *  · redoSafety             — 按工具的效果声明判断这次调用能不能直接重做；
 *  · outcomeUnknownPayload  — 发 tool.outcome_unknown 事件用的载荷。
 */

export interface UnresolvedCall {
  callId: string;
  tool: string;
  agentId: string;
  step?: number;
  inputPreview?: string;
}

interface EventLike {
  type: string;
  agentId?: string | null;
  payload?: Record<string, any>;
}

/** 配对 tool.call_started 与 completed / failed，返回有开始无结果的调用（按开始顺序）。同一个编号在不同代理里各算各的。 */
export function findUnresolvedToolCalls(events: ReadonlyArray<EventLike>): UnresolvedCall[] {
  const open = new Map<string, UnresolvedCall>();
  for (const e of events) {
    const p = e.payload ?? {};
    const callId = typeof p.callId === 'string' ? p.callId : undefined;
    if (!callId) continue;
    const key = `${e.agentId ?? p.agentId ?? 'main'}|${callId}`;
    if (e.type === 'tool.call_started') {
      open.set(key, {
        callId,
        tool: String(p.tool ?? ''),
        agentId: String(e.agentId ?? p.agentId ?? 'main'),
        ...(typeof p.step === 'number' ? { step: p.step } : {}),
        ...(typeof p.inputPreview === 'string' ? { inputPreview: p.inputPreview } : {}),
      });
    } else if (e.type === 'tool.call_completed' || e.type === 'tool.call_failed') {
      open.delete(key);
    }
  }
  return [...open.values()];
}

/**
 * 能不能直接重做：
 *  · safe         — 只读（没声明任何副作用），或声明了幂等；
 *  · verify_first — 声明了不幂等：先核对真实状态，再决定要不要重做；
 *  · unknown      — 有副作用却没声明幂等性，或工具已经找不到（null）：按"先核对"处理，报告里写明"未声明"。
 */
export type RedoSafety = 'safe' | 'verify_first' | 'unknown';

const SIDE_EFFECT_KEYS = ['writesFilesystem', 'launchesProcess', 'accessesNetwork', 'executesForeignCode'] as const;

export function redoSafety(effects: ToolEffects | undefined | null): { redo: RedoSafety; idempotent: boolean | null; sideEffects: Array<typeof SIDE_EFFECT_KEYS[number]> } {
  if (!effects) {
    // null = 工具找不到；undefined = 没声明任何效果（= 只读）
    return effects === null ? { redo: 'unknown', idempotent: null, sideEffects: [] } : { redo: 'safe', idempotent: null, sideEffects: [] };
  }
  const sideEffects = SIDE_EFFECT_KEYS.filter(k => effects[k] === true);
  // 没声明任何副作用 = 只读：可重做；幂等性照实报告（声明了就带出来）
  if (sideEffects.length === 0) return { redo: 'safe', idempotent: effects.idempotent === undefined ? null : effects.idempotent, sideEffects };
  if (effects.idempotent === true) return { redo: 'safe', idempotent: true, sideEffects };
  if (effects.idempotent === false) return { redo: 'verify_first', idempotent: false, sideEffects };
  return { redo: 'unknown', idempotent: null, sideEffects };
}

/**
 * tool.outcome_unknown 的载荷。
 * process 一栏只在工具会起进程时出现：
 *  · interrupted      — 上个进程已经没了，它起的进程是否还在跑无法证实；
 *  · cancelled / step_interrupted — 已经请求结束（尽力杀进程树），是否真的退出同样没有证实。
 */
export function outcomeUnknownPayload(
  call: UnresolvedCall,
  effects: ToolEffects | undefined | null,
  reason: 'interrupted' | 'cancelled' | 'step_interrupted',
): Record<string, any> {
  return {
    callId: call.callId,
    tool: call.tool,
    agentId: call.agentId,
    ...(call.step !== undefined ? { step: call.step } : {}),
    ...(call.inputPreview ? { inputPreview: call.inputPreview } : {}),
    ...redoSafety(effects),
    ...(effects?.launchesProcess ? { process: reason === 'interrupted' ? 'not_proven_exited' : 'kill_requested' } : {}),
    reason,
  };
}

/** 续跑时给模型的说明：点名结果未知的调用、逐条说明能不能重做 */
export function unknownOutcomesNote(calls: ReadonlyArray<{ tool: string; step?: number; redo?: RedoSafety; process?: string }>): string {
  const lines = calls.map(c => {
    const advice = c.redo === 'safe'
      ? 'safe to redo.'
      : c.redo === 'verify_first'
        ? 'do NOT redo blindly: verify the real state first, then decide.'
        : 'idempotency is undeclared, so treat it as NOT safe to redo blindly: verify the real state first.';
    return `- step ${c.step ?? '?'}: ${c.tool} — ${advice}`;
  });
  return (
    '[system] The previous execution in this conversation was interrupted while the tool calls below were IN FLIGHT. ' +
    'Their outcome is UNKNOWN — not "failed" and not "done": they may already have taken effect.\n' +
    lines.join('\n') +
    (calls.some(c => c.process) ? '\nA process started by one of these calls may still be running — check before starting another.' : '')
  );
}
