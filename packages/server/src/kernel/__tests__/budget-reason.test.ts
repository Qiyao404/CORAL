import { describe, it, expect } from 'vitest';
import { AgentLoop, type AgentLoopOptions, type LoopEvent } from '../agent-loop.js';
import { makeSpawnTool, type SpawnDeps } from '../../tools/builtin/spawn.js';
import { makeToolContext, type Tool } from '../../tools/types.js';
import type { ChatRequest, ChatResponse } from '../../providers/types.js';

/**
 * 预算用完要说清楚是哪一种。
 *
 * 现场：一次调研里主控模型给子任务设了 26 步，子任务步数用完后只带回一个 status: "budget_exceeded"，
 * 既没有预算数也没有"是步数还是 token"——主控把它当成 token 问题去分析，整份归因都偏了。
 * status 是给程序看的，调度方（模型 / 人）需要的是一句话：哪一种预算、用了多少、上限多少。
 */

/** 脚本化 LLM：按调用序号返回预设响应 */
class ScriptedLLM {
  calls: ChatRequest[] = [];
  constructor(private script: Array<Partial<ChatResponse>>) {}
  async chat(req: ChatRequest): Promise<ChatResponse> {
    this.calls.push(req);
    const item = this.script[this.calls.length - 1];
    return {
      content: item.content ?? '',
      toolCalls: item.toolCalls ?? [],
      usage: item.usage ?? { inputTokens: 10, outputTokens: 5 },
      stopReason: item.stopReason ?? 'end',
    };
  }
}

const toolCall = (id: string, name: string, input: any = {}) => ({ id, name, input });
const toolRound = (id: string) => ({ stopReason: 'tool_use', toolCalls: [toolCall(id, 'echo')], content: '' });

function echoTool(): Tool {
  return {
    name: 'echo',
    description: 'test tool echo',
    inputSchema: { type: 'object' },
    source: 'builtin',
    permission: 'auto',
    invoke: async (input: any) => ({ ok: true, data: { echoed: input } }),
  };
}

function harness(llm: ScriptedLLM, over: { budget?: Partial<AgentLoopOptions['budget']>; extra?: Partial<AgentLoopOptions> } = {}) {
  const events: LoopEvent[] = [];
  const options: AgentLoopOptions = {
    runId: 'run-t',
    agentId: 'agent-t',
    goal: '测试目标',
    tools: [echoTool()],
    budget: { maxSteps: 8, maxTokens: 1_000_000, ...over.budget },
    signal: new AbortController().signal,
    onEvent: e => events.push(e),
    saveCheckpoint: () => {},
    ...over.extra,
  };
  return { loop: new AgentLoop(llm, options), events };
}

describe('LoopResult.budgetReason — 预算用完是哪一种', () => {
  it('步数用完 → maxSteps', async () => {
    const llm = new ScriptedLLM([toolRound('a'), toolRound('b'), { stopReason: 'end', content: '总结' }]);
    const r = await harness(llm, { budget: { maxSteps: 2 } }).loop.run();
    expect(r.status).toBe('budget_exceeded'); // 前提：确实是预算用完收尾
    expect(r.budgetReason).toBe('maxSteps');
  });

  it('token 用完 → maxTokens', async () => {
    const llm = new ScriptedLLM([
      { stopReason: 'tool_use', toolCalls: [toolCall('a', 'echo')], content: '', usage: { inputTokens: 900, outputTokens: 150 } },
      { stopReason: 'end', content: '总结' },
    ]);
    const r = await harness(llm, { budget: { maxTokens: 1000 } }).loop.run();
    expect(r.status).toBe('budget_exceeded');
    expect(r.budgetReason).toBe('maxTokens');
  });

  it('阶段汇报之后 token 超限 → 同样写明是 token', async () => {
    let asked = false;
    const llm = new ScriptedLLM([{ stopReason: 'end', content: '阶段性结论', usage: { inputTokens: 900, outputTokens: 200 } }]);
    const takeReportRequest = () => !asked && (asked = true);
    const { loop, events } = harness(llm, { budget: { maxTokens: 1000 }, extra: { takeReportRequest } });
    const r = await loop.run();
    expect(events.some(e => e.type === 'loop.progress_report')).toBe(true); // 前提：第一步确实是阶段汇报
    expect(r.status).toBe('budget_exceeded');
    expect(r.budgetReason).toBe('maxTokens');
  });

  it('正常完成 / 被取消 → 不带 budgetReason（没被预算拦下的不要冒充）', async () => {
    const done = await harness(new ScriptedLLM([{ stopReason: 'end', content: '完成' }])).loop.run();
    expect(done.status).toBe('completed');
    expect(done.budgetReason).toBeUndefined();
    const c = new AbortController();
    c.abort();
    const cancelled = await harness(new ScriptedLLM([]), { extra: { signal: c.signal } }).loop.run();
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.budgetReason).toBeUndefined();
  });
});

describe('agent_spawn 结果 — 让调度方分得清"步数用完"和"token 用完"', () => {
  function deps(llm: ScriptedLLM): SpawnDeps {
    return {
      llm,
      baseTools: [{
        name: 'alpha', description: 'test alpha', inputSchema: { type: 'object' }, source: 'builtin', permission: 'auto',
        invoke: async () => ({ ok: true, data: { from: 'alpha' } }),
      }],
      depth: 0,
      maxDepth: 2,
      spawnCounter: { count: 0 },
      maxSpawnsPerRun: 8,
      subBudget: { defaultSteps: 5, defaultTokens: 50000, maxSteps: 10, maxTokens: 100000 },
    };
  }
  const ctx = () => makeToolContext({ runId: 'run-t', emit: () => {}, signal: new AbortController().signal });

  it('步数用完：带 budgetReason、预算数，并用一句话说明', async () => {
    const llm = new ScriptedLLM([
      { stopReason: 'tool_use', toolCalls: [toolCall('s1', 'alpha')], content: '' },
      { stopReason: 'tool_use', toolCalls: [toolCall('s2', 'alpha')], content: '' },
      { stopReason: 'end', content: '只做了一半' },
    ]);
    const r = await makeSpawnTool(deps(llm)).invoke({ goal: '子任务', max_steps: 2 }, ctx());
    const d = r.data as any;
    expect(r.ok).toBe(true);
    expect(d.status).toBe('budget_exceeded'); // 前提：子任务确实是预算用完收尾
    expect(d.budgetReason).toBe('maxSteps');
    expect(d.budget).toEqual({ maxSteps: 2, maxTokens: 50000 });
    expect(d.note).toContain('步数');
    expect(d.note).toContain('2/2');
    // 没做完的那一半内容照常带回
    expect(d.finalContent).toBe('只做了一半');
  });

  it('token 用完：budgetReason = maxTokens，说明里写 token 和用量', async () => {
    const llm = new ScriptedLLM([
      { stopReason: 'tool_use', toolCalls: [toolCall('s1', 'alpha')], content: '', usage: { inputTokens: 900, outputTokens: 150 } },
      { stopReason: 'end', content: '只做了一半', usage: { inputTokens: 10, outputTokens: 5 } },
    ]);
    const r = await makeSpawnTool(deps(llm)).invoke({ goal: '子任务', max_tokens: 1000 }, ctx());
    const d = r.data as any;
    expect(d.status).toBe('budget_exceeded');
    expect(d.budgetReason).toBe('maxTokens');
    expect(d.budget).toEqual({ maxSteps: 5, maxTokens: 1000 });
    expect(d.note).toContain('token');
    expect(d.note).not.toContain('步数');
  });

  it('正常完成：带预算数，不带 budgetReason 和说明', async () => {
    const llm = new ScriptedLLM([{ stopReason: 'end', content: '做完了' }]);
    const r = await makeSpawnTool(deps(llm)).invoke({ goal: '子任务' }, ctx());
    const d = r.data as any;
    expect(d.status).toBe('completed'); // 前提
    expect(d.budget).toEqual({ maxSteps: 5, maxTokens: 50000 });
    expect(d.budgetReason).toBeUndefined();
    expect(d.note).toBeUndefined();
  });
});
