import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { ChatRequest, ChatResponse } from '../../providers/types.js';
import type { Tool } from '../../tools/types.js';
import { toolOk } from '../../tools/types.js';

/**
 * E3 · 记账恒等式（2026-12-30，用账本断言抓"悄悄记错"）
 *
 * 用代数恒等式抓"悄悄记错"：单个数看不出错，几者之间的关系错了才是铁证。这里钉三条——
 *  ① 分账之和 = 总账：run.usage 事件自带分账明细（主循环 / 子代理 / 队友），三者相加必须等于总账，
 *     也必须等于按角色实际发生的模型用量；被取消的任务同样要有这笔账（真实库里 12% 的任务是取消的，
 *     过去它们只有任务行上有数、没有事件，界面因此不显示它们的估算费用）。
 *  ② 序号单调：同一个任务的事件序号从 1 起连续递增。给同一个任务写事件的地方有两处（RunEngine、GraphRunService），
 *     过去各维护一张计数表、互不知情。
 *  ③ 有始有终：首条是 run.created；有且只有一条终态事件，且与任务状态一致。
 *     终态之后还可能有记忆 / 习惯蒸馏等收尾事件，这是设计使然，不算违规。
 */

const tmp = mkdtempSync(join(tmpdir(), 'coral-ledger-'));
process.env.DATABASE_PATH = join(tmp, 'ledger.db');
process.env.MEMORY_DIR = join(tmp, 'memory');
process.env.SKILLS_DIR = join(tmp, 'skills');
mkdirSync(process.env.MEMORY_DIR!, { recursive: true });
mkdirSync(process.env.SKILLS_DIR!, { recursive: true });

const { RunEngine } = await import('../run-engine.js');
const { GraphRunService } = await import('../../services/graph-run-service.js');
const { RunStore } = await import('../../store/run-store.js');
const { RunEventStore } = await import('../../store/run-event-store.js');
const { CheckpointStore } = await import('../../store/checkpoint-store.js');
const { FilesystemSkillRegistry } = await import('../../skill-runtime/filesystem-registry.js');
const { SkillExecutor } = await import('../../skill-runtime/skill-executor.js');
const { closeDb } = await import('../../store/index.js');

const TERMINAL = ['run.completed', 'run.cancelled', 'run.failed'];
const EXPECT_TERMINAL: Record<string, string> = { completed: 'run.completed', cancelled: 'run.cancelled', failed: 'run.failed' };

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
/** 轮询到任务进入终态，再留一小段时间让收尾（记账、蒸馏）跑完 */
async function waitTerminal(store: InstanceType<typeof RunStore>, runId: string, ms = 8000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    await sleep(20);
    if (['completed', 'failed', 'cancelled'].includes(store.get(runId)?.status ?? '')) {
      await sleep(300);
      return store.get(runId)!;
    }
  }
  throw new Error(`任务没有进入终态（当前 ${store.get(runId)?.status}）`);
}

/** 按系统提示区分角色的脚本桩：主循环 / 子代理 / 队友各走各的脚本；逐次记下每个角色实际发生的用量 */
function makeLLM(scripts: { main: Array<Partial<ChatResponse>>; sub: Array<Partial<ChatResponse>>; mate: Array<Partial<ChatResponse>> }) {
  const spent = { main: { in: 0, out: 0 }, sub: { in: 0, out: 0 }, mate: { in: 0, out: 0 } };
  const seen = { main: 0, sub: 0, mate: 0 };
  return {
    spent, seen,
    async chat(req: ChatRequest): Promise<ChatResponse> {
      const sys = String(req.system ?? '');
      const role = sys.includes('You are teammate') ? 'mate' : sys.includes('You are a SUB-AGENT') ? 'sub' : 'main';
      const n = seen[role]++;
      const r = scripts[role][Math.min(n, scripts[role].length - 1)] ?? {};
      const usage = r.usage ?? { inputTokens: 10, outputTokens: 5 };
      spent[role].in += usage.inputTokens;
      spent[role].out += usage.outputTokens;
      return {
        content: r.content ?? '',
        toolCalls: r.toolCalls ?? [],
        usage,
        stopReason: r.stopReason ?? (r.toolCalls?.length ? 'tool_use' : 'end'),
      } as ChatResponse;
    },
    async complete() { return { content: '（测试摘要器）' }; },
    isDemoMode: () => false,
  };
}

function makeEngine(llm: any, extraTools: Tool[] = [], stores = { runStore: new RunStore(), eventStore: new RunEventStore(), checkpointStore: new CheckpointStore() }) {
  const engine = new RunEngine({ llm, skillRegistry, skillExecutor, mcpTools: () => extraTools, ...stores } as any);
  return { engine, ...stores };
}

const call = (id: string, name: string, input: any) => ({ id, name, input });
const eventsOf = (store: InstanceType<typeof RunEventStore>, runId: string) => store.listByRun(runId, 0, 2000);
const sumIn = (s: { in: number; out: number }[]) => s.reduce((n, x) => n + x.in, 0);
const sumOut = (s: { in: number; out: number }[]) => s.reduce((n, x) => n + x.out, 0);

/** 分账明细的形状：三项都有、都是非负整数 */
function expectSplitShape(split: any) {
  expect(split).toEqual({
    main: { in: expect.any(Number), out: expect.any(Number) },
    children: { in: expect.any(Number), out: expect.any(Number) },
    teammates: { in: expect.any(Number), out: expect.any(Number) },
  });
  for (const part of Object.values(split) as any[]) {
    expect(Number.isInteger(part.in) && part.in >= 0).toBe(true);
    expect(Number.isInteger(part.out) && part.out >= 0).toBe(true);
  }
}

describe('E3 · 分账之和 = 总账', () => {
  it('主循环 + 子代理 + 队友一起跑完：run.usage 带分账明细，三者之和等于总账，也等于按角色实际发生的用量', async () => {
    const llm = makeLLM({
      main: [
        { toolCalls: [call('c1', 'todo_write', { todos: [] })], usage: { inputTokens: 1000, outputTokens: 500 } },
        { toolCalls: [call('c2', 'agent_spawn', { goal: '子任务' })], usage: { inputTokens: 800, outputTokens: 400 } },
        { toolCalls: [call('c3', 'team_spawn', { name: 'scout', goal: '找 X' })], usage: { inputTokens: 600, outputTokens: 300 } },
        { toolCalls: [call('c4', 'team_wait', { agents: ['scout'] })], usage: { inputTokens: 400, outputTokens: 200 } },
        { content: '全部完成', usage: { inputTokens: 200, outputTokens: 100 } },
      ],
      sub: [{ content: '子任务完成', usage: { inputTokens: 300, outputTokens: 200 } }],
      mate: [{ content: '侦察完成', usage: { inputTokens: 200, outputTokens: 100 } }],
    });
    const { engine, runStore, eventStore } = makeEngine(llm);
    const { runId } = engine.startRun({ goal: '三方一起干' });
    const run = await waitTerminal(runStore, runId);

    // 前提断言：三个角色确实都发生了模型调用（否则"和为 0 = 0"也算过）
    expect(llm.seen).toEqual({ main: 5, sub: 1, mate: 1 });
    const usage = eventsOf(eventStore, runId).filter(e => e.type === 'run.usage');
    expect(usage).toHaveLength(1);
    const p = usage[0].payload as any;
    expectSplitShape(p.split);
    const parts = [p.split.main, p.split.children, p.split.teammates];
    // 分账 = 按角色实际发生
    expect(p.split.main).toEqual(llm.spent.main);
    expect(p.split.children).toEqual(llm.spent.sub);
    expect(p.split.teammates).toEqual(llm.spent.mate);
    // 分账之和 = 事件里的总账 = 任务行上的总账
    expect(sumIn(parts)).toBe(p.tokensIn);
    expect(sumOut(parts)).toBe(p.tokensOut);
    expect(run.tokens_in).toBe(p.tokensIn);
    expect(run.tokens_out).toBe(p.tokensOut);
    expect(p.tokensIn).toBe(3000 + 300 + 200);
    expect(p.tokensOut).toBe(1800);
  });

  it('执行途中被取消：同样发 run.usage、同样带分账明细，三者之和等于任务行上的总账', async () => {
    let engine!: InstanceType<typeof RunEngine>;
    let runId = '';
    const cancelNow: Tool = {
      name: 'cancel_now', description: '触发取消', inputSchema: { type: 'object' }, source: 'builtin', permission: 'auto',
      invoke: async () => { engine.cancelRun(runId); return toolOk({ cancelled: true }); },
    };
    const llm = makeLLM({
      main: [
        { toolCalls: [call('c1', 'todo_write', { todos: [] })], usage: { inputTokens: 1200, outputTokens: 600 } },
        { toolCalls: [call('c2', 'agent_spawn', { goal: '子任务' })], usage: { inputTokens: 800, outputTokens: 400 } },
        { toolCalls: [call('c3', 'cancel_now', {})], usage: { inputTokens: 500, outputTokens: 300 } },
      ],
      sub: [{ content: '子任务完成', usage: { inputTokens: 300, outputTokens: 200 } }],
      mate: [],
    });
    const made = makeEngine(llm, [cancelNow]);
    engine = made.engine;
    runId = engine.startRun({ goal: '会被取消' }).runId;
    const run = await waitTerminal(made.runStore, runId);
    expect(run.status).toBe('cancelled');
    expect(llm.seen.sub).toBe(1); // 前提：子代理确实跑过

    const usage = eventsOf(made.eventStore, runId).filter(e => e.type === 'run.usage');
    expect(usage).toHaveLength(1);
    const p = usage[0].payload as any;
    expectSplitShape(p.split);
    expect(p.split.children).toEqual(llm.spent.sub);
    expect(sumIn([p.split.main, p.split.children, p.split.teammates])).toBe(p.tokensIn);
    expect(run.tokens_in).toBe(p.tokensIn);
    expect(run.tokens_out).toBe(p.tokensOut);
    expect(p.tokensIn).toBe(1200 + 800 + 300 + 500);
  });
});

describe('E3 · 序号单调', () => {
  it('主循环与 graph 两处交替给同一个任务写事件：序号一路递增，不撞号', () => {
    const stores = { runStore: new RunStore(), eventStore: new RunEventStore(), checkpointStore: new CheckpointStore() };
    stores.runStore.insert({ id: 'r_cross', goal: '两处都会写', mode: 'free' });
    const { engine } = makeEngine(makeLLM({ main: [], sub: [], mate: [] }), [], stores);
    // 与正式接线一致：graph 服务拿的是另一个 RunEventStore 实例，写的是同一个库——发号器必须按库共享，而不是按实例
    const graph = new GraphRunService({ skillExecutor, skillRegistry, runStore: stores.runStore, eventStore: new RunEventStore(), checkpointStore: stores.checkpointStore });
    // 结构用例：直接走两处各自的事件出口，交替写（产品里目前没有让两处同时写一个任务的入口，这里守的是"它们用同一个发号器"）
    const fromEngine = (type: string) => (engine as any).emitRunEvent('r_cross', type, {});
    const fromGraph = (type: string) => (graph as any).emitRunEvent('r_cross', type, {});
    fromEngine('run.created');
    fromGraph('graph.started');
    fromGraph('graph.node_running');
    fromEngine('run.user_input_received');
    fromGraph('graph.node_completed');
    fromEngine('run.completed');

    expect(eventsOf(stores.eventStore, 'r_cross').map(e => [e.seq, e.type])).toEqual([
      [1, 'run.created'], [2, 'graph.started'], [3, 'graph.node_running'],
      [4, 'run.user_input_received'], [5, 'graph.node_completed'], [6, 'run.completed'],
    ]);
  });

  it('重启后新实例给老任务接着写：序号接在已有最后一条之后，不从 1 再数', () => {
    const stores = { runStore: new RunStore(), eventStore: new RunEventStore(), checkpointStore: new CheckpointStore() };
    stores.runStore.insert({ id: 'r_restart', goal: '跨实例', mode: 'free' });
    const first = makeEngine(makeLLM({ main: [], sub: [], mate: [] }), [], stores).engine;
    (first as any).emitRunEvent('r_restart', 'run.created', {});
    (first as any).emitRunEvent('r_restart', 'run.started', {});
    (first as any).emitRunEvent('r_restart', 'run.cancelled', {});
    stores.eventStore.releaseSeq('r_restart'); // 任务结束时会释放它的序号缓存（正式流程里有这一步）
    const second = makeEngine(makeLLM({ main: [], sub: [], mate: [] }), [], stores).engine;
    (second as any).emitRunEvent('r_restart', 'run.usage', {});
    expect(eventsOf(stores.eventStore, 'r_restart').map(e => e.seq)).toEqual([1, 2, 3, 4]);
  });
});

describe('E3 · 有始有终', () => {
  it('跑完一个任务：首条 run.created；序号从 1 起连续；有且只有一条终态且与状态一致', async () => {
    const llm = makeLLM({ main: [{ content: '直接回答', usage: { inputTokens: 70, outputTokens: 30 } }], sub: [], mate: [] });
    const { engine, runStore, eventStore } = makeEngine(llm);
    const { runId } = engine.startRun({ goal: '一次说完' });
    const run = await waitTerminal(runStore, runId);
    const events = eventsOf(eventStore, runId);
    expect(events.length).toBeGreaterThan(2);
    expect(events[0].type).toBe('run.created');
    expect(events.map(e => e.seq)).toEqual(events.map((_, i) => i + 1));
    const terminals = events.filter(e => TERMINAL.includes(e.type));
    expect(terminals).toHaveLength(1);
    expect(terminals[0].type).toBe(EXPECT_TERMINAL[run.status]);
    expect(Object.values(EXPECT_TERMINAL)).toContain(terminals[0].type);
  });
});
