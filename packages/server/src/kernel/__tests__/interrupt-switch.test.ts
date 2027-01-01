import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { ChatRequest, ChatResponse } from '../../providers/types.js';
import type { Tool, ToolContext, ToolEffects } from '../../tools/types.js';
import { toolOk } from '../../tools/types.js';

// 等真实的打断信号与审批落定：满载时单条用例会超过 5 秒的默认上限（实测 2027-01-01：整套并行跑时一次 5.5 秒，单跑稳定通过）
vi.setConfig({ testTimeout: 30_000 });

/**
 * B8 · 运行中输入的第三态「打断」+ B9 · 同一任务中途换模型（2026-12-30）
 *
 * 此前运行中只有两种输入：立即补充（等这一步做完才送达）和排队（留给下一轮）。想"停下、换个说法"只能取消整个任务——
 * 真实库里日常会话 24 次取消有 21 次紧接着在同一会话另起任务，取消时任务已经跑了中位 12 分钟。
 * 打断 = 作废当前这一步（模型调用 / 工具调用），任务不结束，上下文和队列都保留，补充的内容进入下一次模型请求。
 * 发出去就被作废的工具调用结果未知：如实报出来（与 B5 同一套），残缺的那组调用从上下文里拿掉。
 *
 * 换模型：下一步起请求发给新模型；留事件；给新模型一份带预算的交接说明（目标、最近的用户要求、计划状态、最后一条发言）。
 */

const tmp = mkdtempSync(join(tmpdir(), 'coral-interrupt-'));
process.env.DATABASE_PATH = join(tmp, 'interrupt.db');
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
const { saveLlmConfig } = await import('../../services/llm-config-service.js');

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
async function until(cond: () => boolean, what: string, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (cond()) return; await sleep(15); }
  throw new Error(`等不到：${what}`);
}
async function waitTerminal(store: InstanceType<typeof RunStore>, runId: string, ms = 10000) {
  await until(() => ['completed', 'failed', 'cancelled'].includes(store.get(runId)?.status ?? ''), `任务 ${runId} 进入终态`, ms);
  await sleep(250);
  return store.get(runId)!;
}
const call = (id: string, name: string, input: any = {}) => ({ id, name, input });
const abortError = () => Object.assign(new Error('aborted'), { name: 'AbortError' });

type Step = Partial<ChatResponse> | ((req: ChatRequest) => Partial<ChatResponse> | Promise<Partial<ChatResponse>>);
/** 脚本桩：主循环按脚本走，逐次记下请求 */
function makeLLM(script: Step[]) {
  const requests: ChatRequest[] = [];
  let n = 0;
  return {
    requests,
    async chat(req: ChatRequest): Promise<ChatResponse> {
      requests.push(req);
      const item = script[Math.min(n++, script.length - 1)];
      const r = typeof item === 'function' ? await item(req) : item;
      return { content: r.content ?? '', toolCalls: r.toolCalls ?? [], usage: r.usage ?? { inputTokens: 10, outputTokens: 5 }, stopReason: r.stopReason ?? (r.toolCalls?.length ? 'tool_use' : 'end') } as ChatResponse;
    },
    async complete() { return { content: '（测试摘要器）' }; },
    isDemoMode: () => false,
  };
}
const textOf = (req: ChatRequest) => req.messages.map(m => String(m.content ?? '')).join('\n');

/** 模型调用一直不返回，直到这次请求的信号被打断 */
const hangUntilAborted = (req: ChatRequest) => new Promise<Partial<ChatResponse>>((_, reject) => {
  const sig = req.signal;
  const onAbort = () => reject(abortError());
  if (!sig || sig.aborted) onAbort(); else sig.addEventListener('abort', onAbort, { once: true });
});

/** 工具一直不返回，直到工具上下文的信号被打断 */
function hangTool(name: string, effects: ToolEffects): Tool {
  return {
    name, description: `hang: ${name}`, inputSchema: { type: 'object' }, source: 'builtin', permission: 'auto', effects,
    invoke: async (_input: unknown, ctx: ToolContext) => {
      await new Promise((_, reject) => {
        const onAbort = () => reject(abortError());
        if (ctx.signal.aborted) onAbort(); else ctx.signal.addEventListener('abort', onAbort, { once: true });
      });
      throw new Error('unreachable');
    },
  };
}

function makeEngine(llm: any, extraTools: Tool[] = [], extraDeps: Record<string, unknown> = {}) {
  const stores = { runStore: new RunStore(), eventStore: new RunEventStore(), checkpointStore: new CheckpointStore() };
  const engine = new RunEngine({ llm, skillRegistry, skillExecutor, mcpTools: () => extraTools, ...stores, ...extraDeps } as any);
  return { engine, ...stores };
}
const eventsOf = (store: InstanceType<typeof RunEventStore>, runId: string) => store.listByRun(runId, 0, 2000);

describe('B8 · 打断', () => {
  it('打断落在模型调用中途：这一步作废、任务不结束，补充进入下一次模型请求；留下 loop.step_interrupted', async () => {
    const llm = makeLLM([
      { toolCalls: [call('c1', 'todo_write', { todos: [] })] },
      hangUntilAborted, // 第 2 步：模型在生成
      { content: '按新的要求做完了' },
    ]);
    const { engine, runStore, eventStore } = makeEngine(llm);
    const { runId } = engine.startRun({ goal: '先详细调研' });
    await until(() => eventsOf(eventStore, runId).some(e => e.type === 'loop.step_started' && e.payload.step === 2), '第 2 步开始');

    expect(engine.injectUserInput(runId, '只看规则，别写文件').ok).toBe(true);
    expect(engine.interruptStep(runId)).toMatchObject({ ok: true });

    const run = await waitTerminal(runStore, runId);
    expect(run.status).toBe('completed'); // 不是 cancelled：任务没结束
    const events = eventsOf(eventStore, runId);
    const interrupted = events.filter(e => e.type === 'loop.step_interrupted');
    expect(interrupted).toHaveLength(1);
    expect(interrupted[0].payload).toMatchObject({ step: 2, reason: 'user' });
    expect(events.some(e => e.type === 'run.cancelled')).toBe(false);
    expect(llm.requests).toHaveLength(3); // 前提：模型确实被问了第三次
    expect(textOf(llm.requests[2])).toContain('只看规则，别写文件');
    expect(textOf(llm.requests[2])).toContain('interrupted');
  });

  it('打断落在工具执行中途：这次调用报结果未知、不编造结果；残缺的一组从上下文拿掉；后面排队的工具不再执行；补充进入下一次请求', async () => {
    const hang = hangTool('slow_deploy', { launchesProcess: true, idempotent: false });
    let neverRan = false;
    const never: Tool = { name: 'never_tool', description: '不该执行', inputSchema: { type: 'object' }, source: 'builtin', permission: 'auto', effects: { idempotent: true }, invoke: async () => { neverRan = true; return toolOk({}); } };
    const llm = makeLLM([
      { toolCalls: [call('c1', 'slow_deploy', {}), call('c2', 'never_tool', {})] },
      { content: '已按新要求收尾' },
    ]);
    const { engine, runStore, eventStore } = makeEngine(llm, [hang, never]);
    const { runId } = engine.startRun({ goal: '部署上去' });
    await until(() => eventsOf(eventStore, runId).some(e => e.type === 'tool.call_started' && e.toolName === 'slow_deploy'), '工具在执行');
    expect(engine.injectUserInput(runId, '停，别部署了').ok).toBe(true);
    expect(engine.interruptStep(runId).ok).toBe(true);

    const run = await waitTerminal(runStore, runId);
    expect(run.status).toBe('completed');
    expect(neverRan).toBe(false);
    const events = eventsOf(eventStore, runId);
    const unknown = events.filter(e => e.type === 'tool.outcome_unknown');
    expect(unknown).toHaveLength(1);
    expect(unknown[0].payload).toMatchObject({ tool: 'slow_deploy', reason: 'step_interrupted', redo: 'verify_first', process: 'kill_requested' });
    expect(events.some(e => (e.type === 'tool.call_completed' || e.type === 'tool.call_failed') && e.payload.tool === 'slow_deploy')).toBe(false);
    expect(events.find(e => e.type === 'loop.step_interrupted')?.payload).toMatchObject({ step: 1 });
    const second = llm.requests[1];
    expect(second, '模型应被再问一次').toBeDefined();
    expect(second.messages.some(m => m.role === 'assistant' && (m.toolCalls ?? []).some(c => c.name === 'slow_deploy'))).toBe(false); // 残缺的一组拿掉了
    expect(textOf(second)).toContain('停，别部署了');
    expect(textOf(second)).toContain('slow_deploy'); // 点名被作废的调用
  });

  it('打断落在工具执行中途、而这个工具被打断后照常返回结果（派生类工具就是这样回 CANCELLED）：后面排队的工具同样不再执行', async () => {
    // 被 abort 后不抛错、正常返回一个结果的工具
    const abortReturning: Tool = {
      name: 'spawn_like', description: '被打断也正常返回', inputSchema: { type: 'object' }, source: 'builtin', permission: 'auto', effects: { accessesNetwork: true, idempotent: false },
      invoke: async (_input: unknown, ctx: ToolContext) => {
        await new Promise<void>(resolve => {
          if (ctx.signal.aborted) resolve(); else ctx.signal.addEventListener('abort', () => resolve(), { once: true });
        });
        return { ok: false, error: { code: 'CANCELLED', message: 'sub-agent 已随任务取消', retryable: false } };
      },
    };
    let neverRan = false;
    const never: Tool = { name: 'never_tool', description: '不该执行', inputSchema: { type: 'object' }, source: 'builtin', permission: 'auto', effects: { idempotent: true }, invoke: async () => { neverRan = true; return toolOk({}); } };
    const llm = makeLLM([
      { toolCalls: [call('c1', 'spawn_like', {}), call('c2', 'never_tool', {})] },
      { content: '收尾' },
    ]);
    const { engine, runStore, eventStore } = makeEngine(llm, [abortReturning, never]);
    const { runId } = engine.startRun({ goal: '派一个子代理' });
    await until(() => eventsOf(eventStore, runId).some(e => e.type === 'tool.call_started' && e.toolName === 'spawn_like'), '工具在执行');
    expect(engine.injectUserInput(runId, '换个方向').ok).toBe(true);
    expect(engine.interruptStep(runId).ok).toBe(true);
    const run = await waitTerminal(runStore, runId);
    expect(run.status).toBe('completed');
    expect(neverRan).toBe(false);
    expect(eventsOf(eventStore, runId).find(e => e.type === 'loop.step_interrupted')?.payload).toMatchObject({ step: 1 });
    expect(textOf(llm.requests[1])).toContain('换个方向');
    // 已经拿到结果的调用是事实，留着（否则模型不知道派过、会原样再派一遍）；没轮到的那个调用不在请求里
    const req = llm.requests[1];
    expect(req.messages.some(m => m.role === 'tool' && (m as any).toolCallId === 'c1' && String(m.content).includes('CANCELLED'))).toBe(true);
    expect(req.messages.some(m => m.role === 'tool' && (m as any).toolCallId === 'c2')).toBe(false);
    expect(req.messages.filter(m => m.role === 'assistant' && (m.toolCalls ?? []).length > 0).flatMap(m => m.toolCalls!.map(c => c.id))).toEqual(['c1']);
  });

  it('打断落在"等你回答"的反问上：问题作废（source=cancelled）、不再挂着，补充进入下一次请求，任务不结束', async () => {
    const llm = makeLLM([
      { toolCalls: [call('q1', 'ask_user', { question: '要几首？', options: [{ label: '5 首', recommended: true }, { label: '20 首' }] })] },
      { content: '按补充收尾' },
    ]);
    const { engine, runStore, eventStore } = makeEngine(llm);
    const { runId } = engine.startRun({ goal: '做歌单' });
    await until(() => runStore.get(runId)?.status === 'waiting_human', '进入等待回答');
    expect(engine.listPendingQuestions(runId)).toHaveLength(1); // 前提：问题确实挂着
    expect(engine.injectUserInput(runId, '不用问了，5 首').ok).toBe(true);
    expect(engine.interruptStep(runId).ok).toBe(true);
    const run = await waitTerminal(runStore, runId);
    expect(run.status).toBe('completed');
    const events = eventsOf(eventStore, runId);
    expect(events.some(e => e.type === 'question.answered' && e.payload.source === 'cancelled')).toBe(true);
    expect(engine.listPendingQuestions(runId)).toHaveLength(0);
    expect(llm.requests).toHaveLength(2);
    expect(textOf(llm.requests[1])).toContain('不用问了，5 首');
  });

  it('没在执行的任务不能打断：说清楚原因', async () => {
    const llm = makeLLM([{ content: '直接回答' }]);
    const { engine, runStore } = makeEngine(llm);
    expect(engine.interruptStep('r_nope')).toMatchObject({ ok: false });
    const { runId } = engine.startRun({ goal: '一下就完' });
    await waitTerminal(runStore, runId);
    const verdict = engine.interruptStep(runId);
    expect(verdict.ok).toBe(false);
    expect(verdict.message).toContain('终态');
  });
});

describe('B9 · 同一任务中途换模型', () => {
  const LOOPBACK = 'https://127.0.0.1:1/v1';

  it('下一步起请求发给新模型；留下 run.model_switched；带预算的交接说明进入新模型的第一次请求', async () => {
    const llmA = makeLLM([{ toolCalls: [call('c1', 'switch_now', {})] }, { content: '不该再由 A 回答' }]);
    const llmB = makeLLM([{ content: 'B 的最终回答' }]);
    const profileB = saveLlmConfig({ name: '模型 B', baseUrl: LOOPBACK, model: 'model-b', apiKey: 'sk-unit-test-0002', setActive: false });
    let engine!: InstanceType<typeof RunEngine>;
    let runId = '';
    let switched: unknown;
    const switchNow: Tool = { name: 'switch_now', description: '换模型', inputSchema: { type: 'object' }, source: 'builtin', permission: 'auto', effects: { idempotent: false }, invoke: async () => { switched = await engine.switchModel(runId, profileB.profileId); return toolOk({}); } };
    const made = makeEngine(llmA, [switchNow], { modelClientFor: () => llmB });
    engine = made.engine;
    runId = engine.startRun({ goal: '整理这几种牌的规则' }).runId;
    const run = await waitTerminal(made.runStore, runId);
    expect(run.status).toBe('completed');
    expect(switched).toMatchObject({ ok: true, model: 'model-b' });
    expect(llmA.requests).toHaveLength(1); // 第 2 步没再问 A
    expect(llmB.requests).toHaveLength(1);
    expect(run.final_content).toBe('B 的最终回答');
    const events = eventsOf(made.eventStore, runId);
    expect(events.find(e => e.type === 'run.model_switched')?.payload).toMatchObject({ step: 2, to: { model: 'model-b', profileId: profileB.profileId } });
    const digest = events.find(e => e.type === 'run.handoff_digest')?.payload as any;
    expect(digest.budgetChars).toBeGreaterThan(0);
    expect(digest.chars).toBeLessThanOrEqual(digest.budgetChars);
    const seen = textOf(llmB.requests[0]);
    expect(seen).toContain('Handoff digest');
    expect(seen).toContain('整理这几种牌的规则');
  });

  it('换到不存在的配置 / 没在执行的任务 → 拒绝并说明', async () => {
    const llm = makeLLM([{ content: '直接回答' }]);
    const { engine, runStore } = makeEngine(llm, [], { modelClientFor: () => llm });
    const { runId } = engine.startRun({ goal: '一下就完' });
    await waitTerminal(runStore, runId);
    const gone = await engine.switchModel(runId, 'profile_nope');
    expect(gone.ok).toBe(false);
    expect(gone.message).toContain('不存在');
    const finished = saveLlmConfig({ name: '模型 C', baseUrl: LOOPBACK, model: 'model-c', apiKey: 'sk-unit-test-0003', setActive: false });
    const idle = await engine.switchModel(runId, finished.profileId);
    expect(idle.ok).toBe(false);
    expect(idle.message).toContain('终态');
  });
});

describe('接口 · 打断与换模型', () => {
  it('POST /api/runs/:id/input 带 mode=interrupt：收下补充并打断当前步；没在执行的 → 409', async () => {
    const Fastify = (await import('fastify')).default;
    const { registerRunRoutes } = await import('../../api/run.routes.js');
    const llm = makeLLM([hangUntilAborted, { content: '完成' }]);
    const { engine } = makeEngine(llm);
    const app = Fastify({ logger: false });
    registerRunRoutes(app, engine);
    await app.ready();
    try {
      const { runId } = engine.startRun({ goal: '会被打断' });
      await until(() => eventsOf(new RunEventStore(), runId).some(e => e.type === 'loop.step_started' && e.payload.step === 1), '第 1 步开始');
      const res = await app.inject({ method: 'POST', url: `/api/runs/${runId}/input`, headers: { 'content-type': 'application/json' }, payload: { content: '换个方向', mode: 'interrupt' } });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ ok: true, interrupted: true });
      const run = await waitTerminal(engine.store, runId);
      expect(run.status).toBe('completed');
      expect(textOf(llm.requests[1])).toContain('换个方向');
      const gone = await app.inject({ method: 'POST', url: `/api/runs/${runId}/input`, headers: { 'content-type': 'application/json' }, payload: { content: 'x', mode: 'interrupt' } });
      expect(gone.statusCode).toBe(409);
      const bad = await app.inject({ method: 'POST', url: `/api/runs/${runId}/input`, headers: { 'content-type': 'application/json' }, payload: { content: 'x', mode: 'teleport' } });
      expect(bad.statusCode).toBe(400);
    } finally {
      await app.close();
    }
  });
});
