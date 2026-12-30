import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { ChatRequest, ChatResponse } from '../../providers/types.js';
// 这个模块在改动前还不存在：顶层动态 import，拿不到就记为 null——纯函数那一组会在基线里红，
// 真引擎那一组按行为断言、不依赖它，这样 prove.mts 才出示得了"改动前红"
const answerMode = await import('../answer-mode.js').catch(() => null) as typeof import('../answer-mode.js') | null;
const QUICK_MAX_STEPS = answerMode?.QUICK_MAX_STEPS ?? 6;

/**
 * 回答模式（2026-12-30，用户提出）：同一个问题，有时要全面调查，有时只想先初步看几眼。
 *  · 不选 = 详细：现有标准一个字不改（系统提示、工具清单、步数预算都和以前一样）；
 *  · 快速（answerMode: 'quick'）：系统提示带一段"直接给简明答案"的指令；不给派工类工具；步数封顶；
 *    不提供"先汇报阶段性结论"；任务的事件里记着它是快速模式。
 */

const tmp = mkdtempSync(join(tmpdir(), 'coral-quick-mode-'));
process.env.DATABASE_PATH = join(tmp, 'quick.db');
process.env.MEMORY_DIR = join(tmp, 'memory');
process.env.SKILLS_DIR = join(tmp, 'skills');
process.env.RUN_MAX_STEPS = '0';
process.env.RUN_MAX_TOKENS = '0';
mkdirSync(process.env.MEMORY_DIR!, { recursive: true });
mkdirSync(process.env.SKILLS_DIR!, { recursive: true });

const { RunEngine } = await import('../run-engine.js');
const { RunStore } = await import('../../store/run-store.js');
const { RunEventStore } = await import('../../store/run-event-store.js');
const { CheckpointStore } = await import('../../store/checkpoint-store.js');
const { FilesystemSkillRegistry } = await import('../../skill-runtime/filesystem-registry.js');
const { SkillExecutor } = await import('../../skill-runtime/skill-executor.js');
const { registerRunRoutes } = await import('../../api/run.routes.js');
const { closeDb } = await import('../../store/index.js');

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
async function waitTerminal(store: InstanceType<typeof RunStore>, runId: string, ms = 15_000) {
  await until(() => ['completed', 'failed', 'cancelled'].includes(store.get(runId)?.status ?? ''), `任务 ${runId} 进入终态`, ms);
  await sleep(150);
  return store.get(runId)!;
}

/** 脚本桩：请求里带工具就一直调 todo_write（任务永远做不完，直到步数用尽）；不带工具（收尾）就给最终回答 */
function loopingLLM() {
  const requests: ChatRequest[] = [];
  let n = 0;
  return {
    requests,
    async chat(req: ChatRequest): Promise<ChatResponse> {
      requests.push(req);
      if ((req.tools ?? []).some(t => t.name === 'todo_write')) {
        n++;
        return { content: '', toolCalls: [{ id: `c${n}`, name: 'todo_write', input: { todos: [] } }], usage: { inputTokens: 10, outputTokens: 5 }, stopReason: 'tool_use' } as ChatResponse;
      }
      return { content: '做完了一部分', toolCalls: [], usage: { inputTokens: 10, outputTokens: 5 }, stopReason: 'end' } as ChatResponse;
    },
    async complete() { return { content: '（测试摘要器）' }; },
    isDemoMode: () => false,
  };
}
const directLLM = () => {
  const requests: ChatRequest[] = [];
  return {
    requests,
    async chat(req: ChatRequest): Promise<ChatResponse> { requests.push(req); return { content: '直接回答', toolCalls: [], usage: { inputTokens: 10, outputTokens: 5 }, stopReason: 'end' } as ChatResponse; },
    async complete() { return { content: '（测试摘要器）' }; },
    isDemoMode: () => false,
  };
};
function makeEngine(llm: any) {
  const stores = { runStore: new RunStore(), eventStore: new RunEventStore(), checkpointStore: new CheckpointStore() };
  const engine = new RunEngine({ llm, skillRegistry, skillExecutor, ...stores } as any);
  return { engine, ...stores };
}
const eventsOf = (store: InstanceType<typeof RunEventStore>, runId: string) => store.listByRun(runId, 0, 2000);
const toolNames = (req: ChatRequest) => (req.tools ?? []).map(t => t.name);
const SYSTEM_OF = (req: ChatRequest) => [req.system ?? '', ...req.messages.filter(m => m.role === 'system').map(m => String(m.content))].join('\n');

describe('快速模式 · 纯函数', () => {
  const need = () => { if (!answerMode) throw new Error('answer-mode 模块不存在'); return answerMode; };
  it('入参：缺省 / detailed → detailed；quick → quick；别的值抛错不猜', () => {
    expect(need().normalizeAnswerMode(undefined)).toBe('detailed');
    expect(need().normalizeAnswerMode('detailed')).toBe('detailed');
    expect(need().normalizeAnswerMode('quick')).toBe('quick');
    expect(() => need().normalizeAnswerMode('fast')).toThrow(/answerMode/);
    expect(() => need().normalizeAnswerMode(true)).toThrow(/answerMode/);
  });

  it('工具与步数：快速模式拿掉派工类、步数与预算取小；详细模式原样', () => {
    const tools = ['agent_spawn', 'team_spawn', 'team_send', 'http_fetch', 'memory_search', 'fs_read', 'todo_write'].map(name => ({ name }));
    expect(need().applyAnswerModeTools(tools, 'quick').map(t => t.name)).toEqual(['http_fetch', 'memory_search', 'fs_read', 'todo_write']);
    expect(need().applyAnswerModeTools(tools, 'detailed')).toBe(tools);
    expect(QUICK_MAX_STEPS).toBeLessThanOrEqual(10); // "快速"就得真的快：上限是个位数
    expect(need().applyAnswerModeMaxSteps('quick', Infinity)).toBe(QUICK_MAX_STEPS);
    expect(need().applyAnswerModeMaxSteps('quick', 3)).toBe(3);
    expect(need().applyAnswerModeMaxSteps('detailed', 500)).toBe(500);
    expect(need().applyAnswerModeMaxSteps('detailed', Infinity)).toBe(Infinity);
  });

  it('写进系统提示的那段指令：不含具体答案的示例，说了三件事——直接简答、少查、不写文件不派工', () => {
    expect(need().QUICK_MODE_INSTRUCTION).toContain('ANSWER MODE: QUICK');
    expect(need().QUICK_MODE_INSTRUCTION).toMatch(/concisely/);
    expect(need().QUICK_MODE_INSTRUCTION).toMatch(/only when you genuinely do not know/);
    expect(need().QUICK_MODE_INSTRUCTION).toMatch(/do not write files, do not spawn sub-agents/);
  });
});

describe('快速模式 · 真引擎', () => {
  it('不传 = 详细：系统提示没有快速指令、派工工具都在、事件里不记 answerMode', async () => {
    const llm = directLLM();
    const { engine, runStore, eventStore } = makeEngine(llm);
    const { runId } = engine.startRun({ goal: '普通问题' });
    const run = await waitTerminal(runStore, runId);
    expect(run.status).toBe('completed');
    expect(llm.requests).toHaveLength(1); // 前提：模型确实被问了
    expect(SYSTEM_OF(llm.requests[0])).not.toContain('ANSWER MODE: QUICK');
    expect(toolNames(llm.requests[0])).toEqual(expect.arrayContaining(['agent_spawn', 'team_spawn', 'http_fetch', 'todo_write']));
    expect(eventsOf(eventStore, runId).find(e => e.type === 'run.created')?.payload.answerMode).toBeUndefined();
  });

  it('quick：系统提示带快速指令；不给派工类工具（读类还在）；步数封顶——模型想一直做也做不多；事件记 answerMode=quick；不接受阶段性汇报', async () => {
    const llm = loopingLLM();
    const { engine, runStore, eventStore } = makeEngine(llm);
    const { runId } = engine.startRun({ goal: '只想先看几眼规则', answerMode: 'quick' });
    await until(() => runStore.get(runId)?.status === 'running', '任务开跑');
    expect(engine.requestReport(runId).ok).toBe(false); // 快速模式没有"先汇报阶段性结论"这回事
    const run = await waitTerminal(runStore, runId);
    const events = eventsOf(eventStore, runId);
    const steps = events.filter(e => e.type === 'loop.step_started' && e.agentId === 'main').length;
    expect(steps).toBeGreaterThanOrEqual(2); // 前提：模型确实想一直做下去
    expect(steps).toBeLessThanOrEqual(QUICK_MAX_STEPS);
    expect(run.end_reason).toBe('budget_exceeded');
    expect(events.find(e => e.type === 'run.created')?.payload.answerMode).toBe('quick');
    expect(events.some(e => e.type === 'run.report_requested')).toBe(false);
    // 第一次请求：带快速指令；工具里没有派工那一组，读类工具还在
    expect(SYSTEM_OF(llm.requests[0])).toContain('ANSWER MODE: QUICK');
    const names = toolNames(llm.requests[0]);
    expect(names.some(n => /^(agent_spawn|team_)/.test(n))).toBe(false);
    expect(names).toEqual(expect.arrayContaining(['http_fetch', 'memory_search', 'todo_write']));
    // 指令在系统提示的最后（离"怎么回答"最近）
    expect(SYSTEM_OF(llm.requests[0]).trim().endsWith('say so in one sentence.')).toBe(true);
  });

  it('显式 detailed 与不传一样；非法值 → 不创建任务', async () => {
    const llm = directLLM();
    const { engine, runStore, eventStore } = makeEngine(llm);
    const before = runStore.list({ limit: 50 }).items.length;
    expect(() => engine.startRun({ goal: 'x', answerMode: 'fast' as any })).toThrow(/answerMode 只能是/);
    expect(runStore.list({ limit: 50 }).items.length).toBe(before); // 前提：非法值没有留下半截任务
    const { runId } = engine.startRun({ goal: 'y', answerMode: 'detailed' });
    await waitTerminal(runStore, runId);
    expect(SYSTEM_OF(llm.requests[0])).not.toContain('ANSWER MODE: QUICK');
    expect(eventsOf(eventStore, runId).find(e => e.type === 'run.created')?.payload.answerMode).toBeUndefined();
  });
});

describe('快速模式 · 接口', () => {
  it('POST /api/runs 带 answerMode=quick → 201 且事件记着；带别的值 → 400 并说明', async () => {
    const Fastify = (await import('fastify')).default;
    const llm = directLLM();
    const { engine, eventStore } = makeEngine(llm);
    const app = Fastify({ logger: false });
    registerRunRoutes(app, engine);
    await app.ready();
    try {
      const bad = await app.inject({ method: 'POST', url: '/api/runs', headers: { 'content-type': 'application/json' }, payload: { goal: 'x', answerMode: 'fast' } });
      expect(bad.statusCode).toBe(400);
      expect(String(bad.json().error)).toContain('answerMode');
      const ok = await app.inject({ method: 'POST', url: '/api/runs', headers: { 'content-type': 'application/json' }, payload: { goal: '只要一句话', answerMode: 'quick' } });
      expect(ok.statusCode).toBe(201);
      const runId = ok.json().runId;
      await until(() => eventStore.listByRun(runId, 0, 10).some(e => e.type === 'run.created'), '事件落库');
      expect(eventsOf(eventStore, runId).find(e => e.type === 'run.created')?.payload.answerMode).toBe('quick');
    } finally {
      await app.close();
    }
  });
});
