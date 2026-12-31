import { useEffect, useRef, useState } from 'react';
import { api } from '../api/client';
import { insertBySeq, trimEventWindow } from './run-event-window';

/**
 * M1-8：v2 run 实时事件流 hook（M4 审查批次升级）。
 * · GET /api/runs/:id 事件先回放（断线/晚加入不丢），再挂 SSE /api/runs/:id/stream
 * · eventId 去重 + **按 seq 定序插入**（REG-12：REST 回放与 SSE 到达序交错时旧事件
 *   不得回退 UI 状态——todo 清单/工具卡以 seq 为准）
 * · SSE 重连（onopen）时按 afterSeq 游标补拉断线期间的事件（REG-12：断线空洞）
 * · 事件窗口裁剪只裁高频 delta 类事件，结构性事件（todo/run 终态/审批）永久保留
 *   （定序与裁剪的纯逻辑在 run-event-window.ts，可单测）
 * · 只直播、不落库的事件（思考过程 loop.reasoning）不进事件窗口，经 onTransient 旁路交给调用方
 */
export interface RunEventItem {
  eventId: string;
  runId: string;
  seq: number;
  type: string;
  agentId?: string | null;
  toolName?: string | null;
  payload: Record<string, any>;
  timestamp: string;
  /** 前端收到这条事件的本地时刻（思考计时用：服务端时间戳不可信 / 是回放时以它为准） */
  receivedAt?: number;
}

/** 只直播、不落库的事件：服务端不回放，所以不进事件窗口（进窗口会让重连后的回放与实时流对不上） */
export const TRANSIENT_EVENT_TYPES = new Set(['loop.reasoning']);

export function useRunStream(runId?: string, onTransient?: (ev: any) => void) {
  const [events, setEvents] = useState<RunEventItem[]>([]);
  const [deltas, setDeltas] = useState<RunEventItem[]>([]);
  const [connected, setConnected] = useState(false);

  const [loadError, setLoadError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [snapshot, setSnapshot] = useState<{ id: string; status: string; end_reason?: string | null; goal?: string; workspace_id?: string | null; final_content?: string;
    graph?: { nodes: { id: string; skill: string }[]; edges: { from: string; to: string }[] } }>();
  // 回调放 ref：调用方每次渲染传新的闭包也不会让 SSE 重新订阅
  const transientRef = useRef(onTransient);
  transientRef.current = onTransient;

  useEffect(() => {
    setLoadError(false);
    setSnapshot(undefined);
    setEvents([]);
    setDeltas([]);
    setConnected(false);
    if (!runId) return;
    let disposed = false;
    let es: EventSource | undefined;
    let cursor = 0;
    const seen = new Set<string>();
    const receive = (items: RunEventItem[], live = false) => {
      if (disposed) return;
      const fresh: RunEventItem[] = [];
      for (const ev of items) {
        if (!ev?.eventId || seen.has(ev.eventId)) continue;
        seen.add(ev.eventId);
        cursor = Math.max(cursor, ev.seq ?? 0);
        fresh.push(live ? { ...ev, receivedAt: Date.now() } : ev);
      }
      if (!fresh.length) return;
      // 整页回放只合并一次，实时单条仍按序插入。正文独立于可裁剪的事件窗口。
      const merge = (prev: RunEventItem[], batch: RunEventItem[]) => batch.length === 1
        ? insertBySeq(prev, batch[0]) : [...prev, ...batch].sort((a, b) => a.seq - b.seq);
      const main = fresh.filter(e => e.type === 'loop.delta' && (e.agentId ?? 'main') === 'main');
      if (main.length) setDeltas(prev => merge(prev, main));
      setEvents(prev => trimEventWindow(merge(prev, fresh)));
    };
    const backfill = async (after: number) => {
      try {
        for (let round = 0; round < 20 && !disposed; round++) {
          const page = await api.getRunEvents(runId, after);
          receive(page.items ?? []);
          if (!page.items?.length || !(page.nextAfterSeq > after)) break;
          after = page.nextAfterSeq;
        }
      } catch { /* 补拉失败时实时流仍会继续 */ }
    };
    const subscribe = async () => {
      try {
        const detail = await api.getRun(runId);
        if (disposed) return;
        receive(detail.events ?? []);
        setSnapshot(detail.run);
        if (['completed', 'failed', 'cancelled'].includes(detail.run?.status)) return;
      } catch { if (!disposed) setLoadError(true); }
      if (disposed) return;
      let opened = false;
      es = new EventSource(`/api/runs/${runId}/stream${cursor ? '?afterSeq=' + cursor : ''}`);
      es.onopen = () => {
        if (disposed) return;
        setConnected(true);
        if (opened) void backfill(cursor);
        opened = true;
      };
      es.onerror = () => { if (!disposed) setConnected(false); };
      es.onmessage = e => {
        if (disposed) return;
        let item: RunEventItem;
        try { item = JSON.parse(e.data); } catch { return; }
        if (TRANSIENT_EVENT_TYPES.has(item?.type)) transientRef.current?.(item);
        else receive([{ ...item, runId: item.runId ?? runId, seq: item.seq ?? cursor }], true);
        if (item.type === 'run.completed' || item.type === 'run.failed' || item.type === 'run.cancelled') {
          es?.close();
          setConnected(false);
        }
      };
    };
    void subscribe();
    return () => {
      disposed = true;
      es?.close();
    };
  }, [runId, attempt]);

  return { events, connected, deltas, loadError, reload: () => setAttempt(n => n + 1), snapshot: snapshot?.id === runId ? snapshot : undefined };
}

/** 抓取类工具：它们的失败可能让结论不完整（回答旁的提示按它们计数） */
export const FETCH_TOOLS = new Set(['http_fetch', 'skill_web-reader']);
const NETWORK_ERROR_CODES = new Set(['HTTP_FAILED', 'HTTP_TIMEOUT', 'NETWORK_DOWN']);
const NETWORK_ERROR_WORDS = /网络|fetch failed|ECONN|ENOTFOUND|ETIMEDOUT|超时|timeout|NETWORK_DOWN|proxy|代理/i;
/**
 * 回答旁标注抓取失败的门槛。偶发一两次失败很常见、多半不影响结论；
 * 实测网络层失败 ≥5 次的评测题正确率比零失败的低约 10 个百分点——从 3 次起提醒才既有用又不唠叨。
 */
export const FETCH_FAILURE_WARN_AT = 3;

/** "模型正在思考"的起点：这些主循环事件之后、下一条主循环事件之前，模型调用在途 */
const THINKING_TYPES = new Set(['run.started', 'loop.step_started', 'loop.stalled', 'loop.budget_exceeded']);

/** 思考计时的起点：实时事件用本地收到时刻；回放的旧事件用服务端时间戳（本地时钟刚好慢几秒也不至于显示负数或虚高） */
export function eventTime(ev: RunEventItem): number {
  const ts = Date.parse(ev.timestamp ?? '');
  const local = ev.receivedAt ?? Date.now();
  return Number.isFinite(ts) && ts <= local + 5000 ? Math.min(ts, local) : local;
}

export interface ReasoningLive {
  runId: string;
  step: number;
  text: string;
}

/** 思考文本的保留上限：只留最近的（面板本来就是看"此刻在想什么"，不是存档） */
export const REASONING_CAP = 24_000;

/**
 * 思考过程增量的累积（纯函数，可单测）：只收主循环的（子代理的太吵）；
 * 进入新的一步就从头开始 — 上一步的想法不需要留着。
 */
export function appendReasoning(
  cur: ReasoningLive | null,
  ev: { runId?: string; agentId?: string | null; payload?: Record<string, any> },
): ReasoningLive | null {
  if ((ev.agentId ?? 'main') !== 'main') return cur;
  const runId = String(ev.runId ?? '');
  const step = Number(ev.payload?.step ?? 0);
  const base = cur && cur.runId === runId && cur.step === step ? cur.text : '';
  const text = base + String(ev.payload?.delta ?? '');
  return { runId, step, text: text.length > REASONING_CAP ? text.slice(-REASONING_CAP) : text };
}

export type RunErrorClass = 'quota' | 'auth' | 'network' | 'timeout' | 'interrupted';

/**
 * 把模型服务 / 运行时的原始报错归成几类人话（失败原因此前是把原始报错整段甩给用户）。
 * 实测任务失败的头号原因是模型服务的用量上限——用户最该看到的是"额度用完了"，而不是一串英文报错。
 */
export function classifyRunError(error: string | null | undefined): RunErrorClass | null {
  const s = String(error ?? '');
  if (!s) return null;
  if (/使用上限|限额|额度|余额|速率限制|请求频率|rate.?limit|quota|insufficient|\b429\b/i.test(s)) return 'quota';
  if (/api.?key|authentication|unauthorized|invalid.*key|密钥|\b401\b/i.test(s)) return 'auth';
  if (/被中断|interrupted|重启|restart/i.test(s)) return 'interrupted';
  if (/timeout|timed out|超时|ETIMEDOUT/i.test(s)) return 'timeout';
  if (/fetch failed|ECONN|ENOTFOUND|network|网络|proxy|代理/i.test(s)) return 'network';
  return null;
}

/** 从事件流派生 UI 状态（工具卡时间线 / todo 清单 / 待审批 / 终态） */
export function deriveRunView(events: RunEventItem[], snapshot?: { status: string; end_reason?: string | null }) {
  const todos: Array<{ content: string; status: string }> = [];
  const toolCards: Array<{
    callId: string;
    tool: string;
    agentId: string;
    /** unknown = 发出去却没有下文（取消 / 打断 / 进程中断）：既不是失败也不是完成（tool.outcome_unknown） */
    status: 'running' | 'waiting_human' | 'ok' | 'failed' | 'unknown';
    /** 结果未知时：能不能直接重做（safe / verify_first / unknown） */
    redo?: string;
    inputPreview?: string;
    resultPreview?: string;
    error?: string;
    /** 结果太长时全文存进了证据库（tool.evidence_saved）：{ 编号, 字数 }——模型只拿到摘要，界面可以按编号取全文 */
    evidence?: { id: string; chars: number };
  }> = [];
  /** alwaysConfirm = 必须人工确认的审批（每次都要用户本人批准，不吃"总是允许"） */
  const pendingApprovals: Array<{ approvalId: string; callId?: string; tool: string; diff: string | null; input: any; alwaysConfirm?: boolean; workspaceName?: string; fileAction?: 'create' | 'modify' }> = [];
  let finalContent: string | null = null;
  // 归档后可能只剩运行记录；有终态事件时仍由下方的事件覆盖。
  let runStatus: string | null = snapshot && ['completed', 'failed', 'cancelled'].includes(snapshot.status) ? snapshot.status : null;
  let endReason: string | null = runStatus ? snapshot?.end_reason ?? null : null;
  let runError: string | null = null;
  /** 回答模式：run.created 带 answerMode: 'quick' 的是快速模式（缺省 = 详细） */
  let answerMode: 'quick' | 'detailed' | null = null;
  const fetchFailures = { total: 0, network: 0 };

  for (const ev of events) {
    const p = ev.payload ?? {};
    switch (ev.type) {
      case 'run.created':
        if (p.answerMode === 'quick') answerMode = 'quick';
        break;
      case 'todo.updated':
        if (Array.isArray(p.todos)) todos.splice(0, todos.length, ...p.todos);
        break;
      case 'tool.call_started':
        toolCards.push({
          callId: p.callId ?? `${ev.seq}`,
          tool: p.tool ?? ev.toolName ?? '',
          agentId: ev.agentId ?? 'main',
          status: 'running',
          inputPreview: p.inputPreview,
        });
        break;
      case 'tool.call_completed':
      case 'tool.call_failed': {
        const card = [...toolCards].reverse().find(c => c.callId === p.callId && c.status === 'running');
        if (card) {
          card.status = ev.type === 'tool.call_completed' ? 'ok' : 'failed';
          if (p.error) card.error = typeof p.error === 'string' ? p.error : JSON.stringify(p.error);
        }
        // 抓取类工具的失败计数（回答旁的可信度提示）：一次调用内部重试耗尽才计一次
        if (ev.type === 'tool.call_failed' && FETCH_TOOLS.has(String(p.tool ?? ev.toolName ?? ''))) {
          fetchFailures.total++;
          const code = String(p.error?.code ?? '');
          const message = typeof p.error === 'string' ? p.error : String(p.error?.message ?? '');
          if (NETWORK_ERROR_CODES.has(code) || NETWORK_ERROR_WORDS.test(message)) fetchFailures.network++;
        }
        break;
      }
      case 'tool.result_preview': {
        const card = [...toolCards].reverse().find(c => c.callId === p.callId);
        if (card) card.resultPreview = p.preview;
        break;
      }
      case 'tool.evidence_saved': {
        const card = [...toolCards].reverse().find(c => c.callId === p.callId);
        if (card && typeof p.evidenceId === 'string' && p.evidenceId) card.evidence = { id: p.evidenceId, chars: Number(p.chars) || 0 };
        break;
      }
      case 'tool.outcome_unknown': {
        // 发出去却没有下文的调用（B5）：卡片不再转圈，标成"结果未知"
        const card = [...toolCards].reverse().find(c => c.callId === p.callId && c.status === 'running');
        if (card) { card.status = 'unknown'; if (typeof p.redo === 'string') card.redo = p.redo; }
        break;
      }
      case 'tool.approval_required':
        pendingApprovals.push({ approvalId: p.approvalId, ...(p.callId ? { callId: p.callId } : {}), tool: p.tool, diff: p.diff ?? null, input: p.input,
          ...(p.fileAction ? { fileAction: p.fileAction } : {}), ...(p.workspace?.name ? { workspaceName: p.workspace.name } : {}),
          ...(p.alwaysConfirm ? { alwaysConfirm: true } : {}) });
        break;
      case 'tool.approval_resolved': {
        const idx = pendingApprovals.findIndex(a => a.approvalId === p.approvalId);
        if (idx >= 0) pendingApprovals.splice(idx, 1);
        break;
      }
      case 'run.completed':
        runStatus = 'completed';
        endReason = events.some(e => e.type === 'run.budget_exceeded') ? 'budget_exceeded'
          : events.some(e => e.type === 'run.network_down') ? 'network_down'
          : events.some(e => e.type === 'run.verified' && e.payload?.passed === false && e.payload?.totalCount > 0) ? 'verification_failed'
          : typeof p.endReason === 'string' ? p.endReason : (endReason ?? 'final_answer');
        if (typeof p.finalContentPreview === 'string') finalContent = p.finalContentPreview;
        break;
      case 'run.failed': {
        // 失败原因必须带上界面（此前只把状态标成"失败"，用户无从得知为什么）—
        // 原地打转被终止 / 服务重启被中断 / 模型报错，原因都在这个事件的 error 里
        runStatus = 'failed';
        const e = p.error;
        if (typeof e === 'string' && e) runError = e;
        else if (e && typeof e === 'object' && typeof e.message === 'string') runError = e.message;
        break;
      }
      case 'run.cancelled':
        runStatus = 'cancelled';
        // 触发器的单轮时限到期（2026-12-18）：取消事件里带专门的原因——界面据此说明不是用户手动取消的
        if (p.reason === 'trigger_time_limit') endReason = 'time_limit';
        break;
      default:
        break;
    }
  }
  // 原地打转被运行时终止（终态事件是 run.failed，原因另发 run.stalled — 界面据此给出"继续"入口）
  if (runStatus === 'failed' && events.some(e => e.type === 'run.stalled')) endReason = 'stalled';
  // 任务已终态：还"挂着"的审批必然是残留（如服务重启被中断的任务，事件流里没有 resolved 事件）— 不再等人操作
  if (runStatus && ['completed', 'failed', 'cancelled'].includes(runStatus)) pendingApprovals.length = 0;
  for (const approval of pendingApprovals) {
    const card = toolCards.find(c => c.callId === approval.callId && c.status === 'running');
    if (card) card.status = 'waiting_human';
  }
  return { todos, toolCards, pendingApprovals, finalContent, runStatus, endReason, runError, fetchFailures, answerMode };
}

/**
 * 主循环此刻是否在等模型（"模型思考中"）：看最后一条主循环事件是不是一次模型调用的起点。
 * 只认主循环 — 子代理 / 队友的事件（它们自己的 step_started、delta）与主线程是否在思考无关。
 * 限流事件（loop.rate_limited，2026-12-23）不算"新的进展"：等重试的这段时间模型仍在途，
 * 所以跳过它往前找——计时不打断、也不重新计时。
 */
export function deriveThinking(events: RunEventItem[], runStatus: string | null): { since: number; step: number } | null {
  if (runStatus) return null;
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    if ((ev.agentId ?? 'main') !== 'main' || ev.type === 'loop.rate_limited') continue;
    if (!THINKING_TYPES.has(ev.type)) return null;
    return { since: eventTime(ev), step: Number(ev.payload?.step ?? 0) };
  }
  return null;
}

export interface UndeliveredInput {
  inputId: string;
  chars: number;
  /** 用户当时写的话（收下的事件里带了正文才有）；没带 → undefined */
  content?: string;
}

/**
 * 没送达的用户补充（2026-12-25）：任务中断或结束时，收下了却没交给模型的话。
 * 服务端发 run.user_input_undelivered（只列编号 / 字数）；正文去"收下"的事件（run.user_input_received）里按编号取回。
 * 没有这条事件 → 空。
 */
export function deriveUndeliveredInputs(events: RunEventItem[]): UndeliveredInput[] {
  /** 收下的事件：编号 → 字数与正文（正文在开关关掉时没有） */
  const received = new Map<string, { chars: number; content?: string }>();

  const out: UndeliveredInput[] = [];
  const seen = new Set<string>();
  for (const ev of events) {
    const p = ev.payload ?? {};
    if (ev.type === 'run.user_input_received' && typeof p.inputId === 'string') {
      received.set(p.inputId, { chars: Number(p.chars) || 0, ...(typeof p.content === 'string' ? { content: p.content } : {}) });
    } else if (ev.type === 'run.user_input_undelivered' && Array.isArray(p.inputs)) {

      for (const item of p.inputs as Array<{ inputId?: unknown; chars?: unknown }>) {
        const inputId = typeof item?.inputId === 'string' ? item.inputId : '';
        if (!inputId || seen.has(inputId)) continue;
        seen.add(inputId);
        // 字数以"收下"的那条为准（原始记录）；找不到它（更早的事件被淘汰）才用这条事件里给的
        const original = received.get(inputId);
        out.push({
          inputId,
          chars: original?.chars ?? (Number(item.chars) || 0),
          ...(original?.content !== undefined ? { content: original.content } : {}),
        });
      }
    }
  }
  return out;
}

export interface MidRunInput {
  inputId: string;
  chars: number;
  content?: string;
  /** yes = 服务端回执已送达模型；pending = 收下了、还没到步边界；no = 任务结束时没送达 */
  delivered: 'yes' | 'pending' | 'no';
}

/**
 * 任务中途补充（2026-12-30，用户反馈：补充成功了，但界面上看不出来）。
 * 收下的事件（run.user_input_received）与送达回执（run.user_input_injected）按编号对账；
 * 任务收尾时的 run.user_input_undelivered 列出没送达的编号。数据全在事件里：重开页面照样还原。
 */
export function deriveMidRunInputs(events: RunEventItem[]): MidRunInput[] {
  const out: MidRunInput[] = [];
  const byId = new Map<string, MidRunInput>();
  for (const ev of events) {
    const p = ev.payload ?? {};
    if (ev.type === 'run.user_input_received' && typeof p.inputId === 'string' && !byId.has(p.inputId)) {
      const item: MidRunInput = {
        inputId: p.inputId, chars: Number(p.chars) || 0,
        ...(typeof p.content === 'string' ? { content: p.content } : {}),
        delivered: 'pending',
      };
      byId.set(p.inputId, item);
      out.push(item);
    } else if (ev.type === 'run.user_input_injected' && typeof p.inputId === 'string') {
      const item = byId.get(p.inputId);
      if (item) item.delivered = 'yes';
    } else if (ev.type === 'run.user_input_undelivered') {
      // 任务收尾 / 重启收尸时的"没送达"名单（只列编号）
      for (const it of (Array.isArray(p.inputs) ? p.inputs : []) as Array<{ inputId?: unknown }>) {
        const item = typeof it?.inputId === 'string' ? byId.get(it.inputId) : undefined;
        if (item) item.delivered = 'no';
      }
    }
  }
  return out;
}

/** 复盘"看过但决定不改"的一条留痕（服务端事件 evolution.no_change 的载荷） */
export interface EvolutionNoChangeNote {
  /** 哪个阶段说的：技能修订 / 新技能 / 画像 */
  stage: 'skill_revision' | 'skill_new' | 'profile_update';
  /** skip = 模型看过轨迹，认为证据不支持改动；invalid = 给了稿但没过校验 */
  outcome: 'skip' | 'invalid';
  /** skip：模型的话（可空）；invalid：没过校验的原因 */
  note: string;
  skillName?: string;
}

const NO_CHANGE_STAGES = new Set(['skill_revision', 'skill_new', 'profile_update']);

/**
 * 复盘留痕（2026-12-25）：任务跑完后，模型看过这次的过程、决定不改。服务端发 evolution.no_change。
 * 按事件顺序列出；阶段或结论对不上的载荷跳过（不让界面因为一条坏事件崩掉）。没有这种事件 → 空。
 */
export function deriveEvolutionNotes(events: RunEventItem[]): EvolutionNoChangeNote[] {
  const out: EvolutionNoChangeNote[] = [];
  for (const ev of events) {
    if (ev.type !== 'evolution.no_change') continue;
    const p = ev.payload ?? {};
    const stage = String(p.stage ?? '');
    const outcome = String(p.outcome ?? '');
    if (!NO_CHANGE_STAGES.has(stage) || (outcome !== 'skip' && outcome !== 'invalid')) continue;
    out.push({
      stage: stage as EvolutionNoChangeNote['stage'],
      outcome,
      note: typeof p.note === 'string' ? p.note : '',
      ...(typeof p.skillName === 'string' && p.skillName ? { skillName: p.skillName } : {}),
    });
  }
  return out;
}

/** 估算费用的写法：金额小的时候多留一两位小数，免得四舍五入之后显示成 $0.0000 */
export function formatCostUsd(usd: number): string {
  const abs = Math.abs(usd);
  return `$${abs >= 1 ? usd.toFixed(2) : abs >= 0.01 ? usd.toFixed(3) : usd.toFixed(4)}`;
}

/**
 * 任务收尾时的估算费用（2026-12-23）：来自主循环的 run.usage 事件。
 * costUsd 是数 = 按单价算出来的；null = 没填单价（或这条任务是老版本跑的，没算过）；还没收尾 → 整体为 null。
 */
export function deriveCostUsage(events: RunEventItem[], runStatus: string | null): { costUsd: number | null } | null {
  if (!runStatus) return null;
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    if (ev.type !== 'run.usage' || (ev.agentId ?? 'main') !== 'main') continue;
    return { costUsd: typeof ev.payload?.costUsd === 'number' ? ev.payload.costUsd : null };
  }
  return null;
}

export interface RateLimitNotice {
  step: number;
  /**
   * 谁在重试（2026-12-23 真机核对后补）：'sdk' = 模型 SDK 自己在试（它默认先重试 2 次，照服务端给的时间等；
   * 这一层不知道是第几次、会等多久）；'runtime' = 平台的重试层（SDK 放弃之后才轮到它）
   */
  by: 'sdk' | 'runtime';
  /** 第几次重试（从 1 起）；只有平台重试层才有 */
  attempt?: number;
  /** 实际多久后再发；只有平台重试层才有 */
  delayMs?: number;
  /** 服务端说的"多久之后恢复"；服务端没说就不带 */
  retryAfterMs?: number;
}

/**
 * 主循环是不是正卡在模型限流上（2026-12-23）：最后一条主循环事件是 loop.rate_limited 时返回它的要点，界面据此说明
 * "在等什么、还要等多久"。限流之后模型一回话、或一开始调工具，提示就消失。只认主循环；任务已终态不提示。
 */
export function deriveRateLimitNotice(events: RunEventItem[], runStatus: string | null): RateLimitNotice | null {
  if (runStatus) return null;
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    if ((ev.agentId ?? 'main') !== 'main') continue;
    if (ev.type !== 'loop.rate_limited') return null;
    const p = ev.payload ?? {};
    const retryAfterMs = typeof p.retryAfterMs === 'number' && Number.isFinite(p.retryAfterMs) ? p.retryAfterMs : undefined;
    if (p.by === 'sdk') return { step: Number(p.step ?? 0), by: 'sdk', ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) };
    const attempt = Number(p.attempt);
    const delayMs = Number(p.delayMs);
    if (!Number.isFinite(attempt) || !Number.isFinite(delayMs)) return null;
    return {
      step: Number(p.step ?? 0),
      by: 'runtime',
      attempt,
      delayMs,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    };
  }
  return null;
}
