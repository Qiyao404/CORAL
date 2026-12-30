import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { ChatRequest, ChatResponse } from '../../providers/types.js';
import type { Tool, ToolContext, ToolEffects } from '../../tools/types.js';
import { toolOk } from '../../tools/types.js';

/**
 * B5 + B16 · 「结果未知」显式化 + 故障注入（2026-12-30）
 *
 * 一次工具调用发出去之后，进程没了 / 任务被取消了——它到底做没做成？既不是"失败"（可能已经写盘、已经发出请求），
 * 也不是"完成"（没人拿到结果）。过去这种情况在事件流里只是一条没有下文的 tool.call_started；
 * 而续接历史时的清理会把这组残缺调用整组删掉，模型续跑时根本不知道有过这么一回，可能原样再做一遍。
 *
 * 这里用确定性的故障模型（真引擎 + 脚本桩 + 一个到取消为止一直挂着不返回的工具）钉三件事：
 *  ① 进程在工具调用中途消失 → 重启收尸时如实报 tool.outcome_unknown：带"能不能重做"（按幂等标记）、
 *     "进程是否已退出"（重启后无法证实）、不算失败也不算完成；
 *  ② 同一会话续跑 → 模型拿到的第一批消息里点名这些调用、要求先核对再动手；运行时自己不重做；
 *  ③ 取消落在工具执行中途 → 同样报结果未知（进程：已请求结束）。
 * 真实库里量到：悬空的调用全史 3 次，都在被中断的任务里（被中断的任务共 5 个）。
 */

const tmp = mkdtempSync(join(tmpdir(), 'coral-unknown-'));
process.env.DATABASE_PATH = join(tmp, 'unknown.db');
process.env.MEMORY_DIR = join(tmp, 'memory');
process.env.SKILLS_DIR = join(tmp, 'skills');
mkdirSync(process.env.MEMORY_DIR!, { recursive: true });
mkdirSync(process.env.SKILLS_DIR!, { recursive: true });

const { RunEngine } = await import('../run-engine.js');
const { RunStore } = await import('../../store/run-store.js');
const { RunEventStore } = await import('../../store/run-event-store.js');
const { CheckpointStore } = await import('../../store/checkpoint-store.js');
const { FilesystemSkillRegistry } = await import('../../skill-runtime/filesystem-registry.js');
const { SkillExecutor } = await import('../../skill-runtime/skill-executor.js');
const { closeDb } = await import('../../store/index.js');
// 纯函数在用例内部再取：改动前这个模块还不存在，放在顶层会让整份用例加载失败（那种红不算数）
const pure = async () => await import('../unresolved-calls.js');

let skillRegistry: InstanceType<typeof FilesystemSkillRegistry>;
let skillExecutor: InstanceType<typeof SkillExecutor>;
beforeAll(async () => {
  skillRegistry = new FilesystemSkillRegistry(process.env.SKILLS_DIR!);
  await skillRegistry.reloadAll();
  skillExecutor = new SkillExecutor(skillRegistry);
});
afterAll(() => {
  closeDb();
  rmSync(tmp, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
/** 轮询到条件成立（不用固定等待） */
async function until(cond: () => boolean | Promise<boolean>, what: string, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await cond()) return; await sleep(15); }
  throw new Error(`等不到：${what}`);
}
async function waitTerminal(store: InstanceType<typeof RunStore>, runId: string, ms = 8000) {
  await until(() => ['completed', 'failed', 'cancelled'].includes(store.get(runId)?.status ?? ''), `任务 ${runId} 进入终态`, ms);
  await sleep(200); // 让收尾（记账等）跑完
  return store.get(runId)!;
}

const call = (id: string, name: string, input: any = {}) => ({ id, name, input });

/** 脚本桩：主循环按脚本走，逐次记下请求（核对"模型看到了什么"） */
function makeLLM(main: Array<Partial<ChatResponse> | ((req: ChatRequest) => Partial<ChatResponse>)>) {
  const requests: ChatRequest[] = [];
  let n = 0;
  return {
    requests,
    async chat(req: ChatRequest): Promise<ChatResponse> {
      requests.push(req);
      const item = main[Math.min(n++, main.length - 1)] ?? {};
      const r = typeof item === 'function' ? item(req) : item;
      return {
        content: r.content ?? '', toolCalls: r.toolCalls ?? [],
        usage: r.usage ?? { inputTokens: 10, outputTokens: 5 },
        stopReason: r.stopReason ?? (r.toolCalls?.length ? 'tool_use' : 'end'),
      } as ChatResponse;
    },
    async complete() { return { content: '（测试摘要器）' }; },
    isDemoMode: () => false,
  };
}

/** 故障模型：到取消为止一直挂着不返回的工具（= "进程在它执行中途消失"时它留在事件流里的样子） */
function hangTool(name: string, effects: ToolEffects) {
  let calls = 0;
  const tool: Tool = {
    name, description: `hang: ${name}`, inputSchema: { type: 'object' }, source: 'builtin', permission: 'auto', effects,
    invoke: async (_input: unknown, ctx: ToolContext) => {
      calls++;
      await new Promise((_, reject) => {
        const onAbort = () => { const e = new Error('aborted'); e.name = 'AbortError'; reject(e); };
        if (ctx.signal.aborted) onAbort(); else ctx.signal.addEventListener('abort', onAbort, { once: true });
      });
      throw new Error('unreachable');
    },
  };
  return { tool, count: () => calls };
}

function makeEngine(llm: any, extraTools: Tool[], stores = { runStore: new RunStore(), eventStore: new RunEventStore(), checkpointStore: new CheckpointStore() }) {
  const engine = new RunEngine({ llm, skillRegistry, skillExecutor, mcpTools: () => extraTools, ...stores } as any);
  return { engine, ...stores };
}
const eventsOf = (store: InstanceType<typeof RunEventStore>, runId: string) => store.listByRun(runId, 0, 2000);
const unknownOf = (store: InstanceType<typeof RunEventStore>, runId: string) =>
  eventsOf(store, runId).filter(e => e.type === 'tool.outcome_unknown').map(e => e.payload);

describe('纯函数 · 有开始无结果的调用', () => {
  it('按调用编号配对：完成了的、失败了的都不算，只剩悬空的；不同代理的同名编号互不干扰', async () => {
    const { findUnresolvedToolCalls } = await pure();
    const ev = (type: string, payload: Record<string, any>, agentId = 'main') => ({ type, agentId, payload });
    const got = findUnresolvedToolCalls([
      ev('tool.call_started', { callId: 'a', tool: 'http_fetch', step: 1 }),
      ev('tool.call_completed', { callId: 'a', tool: 'http_fetch' }),
      ev('tool.call_started', { callId: 'b', tool: 'shell_run', step: 2 }),
      ev('tool.call_failed', { callId: 'b', tool: 'shell_run', error: { code: 'X' } }),
      ev('tool.call_started', { callId: 'c', tool: 'shell_run', step: 3, inputPreview: '{"command":"ls"}' }),
      ev('tool.call_started', { callId: 'c', tool: 'fs_write', step: 1 }, 'sub-1'),
      ev('tool.call_completed', { callId: 'c', tool: 'fs_write' }, 'sub-1'),
      ev('loop.step_started', { step: 4 }),
    ]);
    expect(got).toEqual([{ callId: 'c', tool: 'shell_run', agentId: 'main', step: 3, inputPreview: '{"command":"ls"}' }]);
  });

  it('重做安全档：只读 = 可重做；声明幂等 = 可重做；声明不幂等 = 先核对；有副作用却没声明 = 未声明（按先核对处理）', async () => {
    const { redoSafety } = await pure();
    expect(redoSafety(undefined)).toEqual({ redo: 'safe', idempotent: null, sideEffects: [] });
    expect(redoSafety({ accessesNetwork: true, idempotent: true })).toEqual({ redo: 'safe', idempotent: true, sideEffects: ['accessesNetwork'] });
    expect(redoSafety({ writesFilesystem: true, idempotent: false })).toEqual({ redo: 'verify_first', idempotent: false, sideEffects: ['writesFilesystem'] });
    expect(redoSafety({ launchesProcess: true, writesFilesystem: true })).toEqual({ redo: 'unknown', idempotent: null, sideEffects: ['writesFilesystem', 'launchesProcess'] });
  });
});

describe('写类内置工具必须显式声明幂等性', () => {
  it('凡声明了副作用的内置工具，idempotent 都不能缺（缺 = 没人想过它出了未知结果能不能重做）', async () => {
    const { engine } = makeEngine(makeLLM([{ content: 'x' }]), []);
    // 测试环境默认不开 shell 工具（SHELL_TOOL_ENABLED），这里直接并进来一起查
    const { makeShellTool } = await import('../../tools/builtin/shell.js');
    const tools = [...((engine as any).buildTools('r_fence', { id: 'ws_x', name: 'ws', dir: tmp, permission: 'auto' }).tools as Tool[]), makeShellTool()];
    expect(tools.length).toBeGreaterThan(10); // 前提：确实拿到了工具清单
    const withSideEffects = tools.filter(t => t.effects && (t.effects.writesFilesystem || t.effects.launchesProcess || t.effects.accessesNetwork || t.effects.executesForeignCode));
    const names = withSideEffects.map(t => t.name);
    for (const must of ['shell_run', 'fs_write', 'fs_edit', 'http_fetch', 'agent_spawn']) expect(names).toContain(must);
    expect(withSideEffects.filter(t => typeof t.effects!.idempotent !== 'boolean').map(t => t.name)).toEqual([]);
  });
});

describe('故障注入 · 真引擎 + 确定性故障模型', () => {
  it('故障①进程在工具调用中途消失 → 重启收尸时报"结果未知"（带能不能重做、进程是否已退出）；续跑时点名这些调用，运行时不自己重做', async () => {
    const stores = { runStore: new RunStore(), eventStore: new RunEventStore(), checkpointStore: new CheckpointStore() };
    const hang = hangTool('hang_shell', { launchesProcess: true, writesFilesystem: true, idempotent: false });
    const before = makeEngine(makeLLM([
      { toolCalls: [call('c1', 'todo_write', { todos: [] })], usage: { inputTokens: 100, outputTokens: 50 } },
      { toolCalls: [call('c2', 'hang_shell', { command: 'deploy' })], usage: { inputTokens: 80, outputTokens: 40 } },
      { content: '不该跑到这里' },
    ]), [hang.tool], stores).engine;
    const { runId } = before.startRun({ goal: '会中断的任务', sessionId: 's-restart' });
    await until(() => eventsOf(stores.eventStore, runId).some(e => e.type === 'tool.call_started' && e.toolName === 'hang_shell'), '工具调用发出去');
    expect(hang.count()).toBe(1); // 前提：调用确实发出去了、正挂着

    // 故障注入：这个进程"消失"（不等它的循环），换一个新实例接着——= 重启后的进程
    const after = makeEngine(makeLLM([{ content: 'x' }]), [hang.tool], stores).engine;
    expect(after.reconcileInterruptedRuns()).toBe(1);

    const unknown = unknownOf(stores.eventStore, runId);
    expect(unknown).toHaveLength(1);
    expect(unknown[0]).toMatchObject({
      tool: 'hang_shell', agentId: 'main', step: 2, redo: 'verify_first', idempotent: false,
      sideEffects: ['writesFilesystem', 'launchesProcess'], process: 'not_proven_exited', reason: 'interrupted',
    });
    const failed = eventsOf(stores.eventStore, runId).find(e => e.type === 'run.failed');
    expect(failed?.payload).toMatchObject({ interrupted: true, unresolvedCalls: 1 });
    expect(stores.runStore.get(runId)!.status).toBe('failed');
    // 不编造结果：这次调用没有 completed / failed
    expect(eventsOf(stores.eventStore, runId).some(e => (e.type === 'tool.call_completed' || e.type === 'tool.call_failed') && e.payload.tool === 'hang_shell')).toBe(false);

    // 续跑：同一会话发"继续"。模型拿到的第一批消息里必须点名这次调用、要求先核对；运行时自己不重做
    const llm = makeLLM([{ content: '已核对现场' }]);
    const resumedAt = makeEngine(llm, [hang.tool], stores).engine;
    const second = resumedAt.startRun({ goal: '继续', sessionId: 's-restart', continueSession: true });
    const run2 = await waitTerminal(stores.runStore, second.runId);
    expect(run2.status).toBe('completed'); // 前提：续跑真的跑起来了
    const seen = llm.requests[0].messages.map(m => String(m.content)).join('\n---\n');
    expect(seen).toContain('outcome');
    expect(seen).toContain('hang_shell');
    expect(seen).toContain('UNKNOWN');
    expect(seen).toContain('verify');
    expect(hang.count()).toBe(1);

    // 收尾：让"消失"的那个实例真的停下（真实场景里它已经不在了）
    before.cancelRun(runId);
    await sleep(100);
  });

  it('故障②取消落在工具执行中途 → 这次调用报"结果未知"（进程：已请求结束、未证实）', async () => {
    const hang = hangTool('hang_proc', { launchesProcess: true, idempotent: false });
    let engine!: InstanceType<typeof RunEngine>;
    const made = makeEngine(makeLLM([{ toolCalls: [call('k1', 'hang_proc', {})] }]), [hang.tool]);
    engine = made.engine;
    const { runId } = engine.startRun({ goal: '会被取消的任务' });
    await until(() => eventsOf(made.eventStore, runId).some(e => e.type === 'tool.call_started' && e.toolName === 'hang_proc'), '工具调用发出去');
    engine.cancelRun(runId);
    const run = await waitTerminal(made.runStore, runId);
    expect(run.status).toBe('cancelled');
    const unknown = unknownOf(made.eventStore, runId);
    expect(unknown).toHaveLength(1);
    expect(unknown[0]).toMatchObject({ tool: 'hang_proc', step: 1, redo: 'verify_first', process: 'kill_requested', reason: 'cancelled' });
  });

  it('对照：悬空的是只读工具 → 报"可重做"，不带进程一栏；悬空调用被正常收尾的不报', async () => {
    const hang = hangTool('hang_read', { idempotent: true });
    const quick: Tool = { name: 'quick', description: 'quick', inputSchema: { type: 'object' }, source: 'builtin', permission: 'auto', effects: { idempotent: true }, invoke: async () => toolOk({ ok: 1 }) };
    let engine!: InstanceType<typeof RunEngine>;
    const made = makeEngine(makeLLM([{ toolCalls: [call('q1', 'quick', {}), call('h1', 'hang_read', {})] }]), [hang.tool, quick]);
    engine = made.engine;
    const { runId } = engine.startRun({ goal: '一个正常一个悬空' });
    await until(() => eventsOf(made.eventStore, runId).some(e => e.type === 'tool.call_started' && e.toolName === 'hang_read'), '悬空的调用发出去');
    engine.cancelRun(runId);
    await waitTerminal(made.runStore, runId);
    const unknown = unknownOf(made.eventStore, runId);
    expect(unknown.map(u => u.tool)).toEqual(['hang_read']); // 正常完成的 quick 不在名单里
    expect(unknown[0]).toMatchObject({ redo: 'safe', idempotent: true, sideEffects: [] });
    expect('process' in unknown[0]).toBe(false);
  });
});
