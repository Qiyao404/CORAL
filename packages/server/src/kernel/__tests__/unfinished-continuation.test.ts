import { describe, it, expect } from 'vitest';
import { AgentLoop, type AgentLoopOptions, type LoopEvent } from '../agent-loop.js';
import { listsUnfinishedWork, hasRoomToContinue, unfinishedPushback, type BudgetUsage } from '../quality-gate.js';
import { makeSpawnTool, type SpawnDeps } from '../../tools/builtin/spawn.js';
import { makeToolContext, type Tool } from '../../tools/types.js';
import type { ChatRequest, ChatResponse } from '../../providers/types.js';

/**
 * 未完成事项续跑：最终答复列了"未完成事项"、预算却还有富余 → 打回继续做。
 *
 * 现场：25 次跑完的普通任务里 6 次带这一节，其中 3 次预算没设上限、只跑了 10～21 步就收工——不是跑不动，是自己停的。
 * 诚实列出未完成事项是对的（收工门明确不拦它）；缺的是"能做而不做"这一类没人管：
 * 收工门只认推脱话术，未竟任务守卫要求"结尾是空头承诺 + 清单有欠账"，而系统提示又要求收尾前把清单全部标完成。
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
      usage: item.usage ?? { inputTokens: 100, outputTokens: 50 },
      stopReason: item.stopReason ?? 'end',
    };
  }
}

const toolCall = (id: string, name: string, input: any = {}) => ({ id, name, input });
const toolRound = (id: string) => ({ stopReason: 'tool_use', toolCalls: [toolCall(id, 'echo')], content: '' });
const WITH_SECTION = '第一部分做完了。\n\n## 未完成事项\n- 第二项还没查';
const DONE = '全部做完';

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
const count = (events: LoopEvent[], type: string) => events.filter(e => e.type === type).length;

describe('listsUnfinishedWork — 最终答复里有没有"未完成事项"这一节', () => {
  it('标题、带括号的标题、加粗起头的行都算', () => {
    for (const t of [
      '做完了。\n\n## 未完成事项\n- 甲',
      '## 未完成事项（诚实说明）\n| 项 | 状态 |',
      '**说明与未完成事项**\n- 甲',
      'Answer\n\n## Unfinished items\n- a',
      '### Remaining work\n- a',
    ]) expect(listsUnfinishedWork(t), JSON.stringify(t)).toBe(true);
  });

  it('正文里提到、没有这一节、空内容都不算', () => {
    for (const t of [
      '全部完成。',
      '',
      '这一节讲的是如何写未完成事项：如实、具体。',
      '做或如实列出未完成事项。针对未经核实的修改与提前宣告完成，各自有守卫。',
      '## 完成情况\n- 第一项：已做\n- 未完成事项：无',
    ]) expect(listsUnfinishedWork(t), JSON.stringify(t)).toBe(false);
  });
});

describe('hasRoomToContinue — 预算还有没有富余', () => {
  const usage = (over: Partial<BudgetUsage>): BudgetUsage => ({ steps: 2, maxSteps: 20, tokens: 2000, maxTokens: 20000, ...over });

  it('步数与 token 都剩得多 → 有', () => {
    expect(hasRoomToContinue(usage({}))).toBe(true);
  });

  it('步数或 token 任意一个快用完 → 没有（打回也做不了事）', () => {
    expect(hasRoomToContinue(usage({ steps: 18 }))).toBe(false);
    expect(hasRoomToContinue(usage({ tokens: 19000 }))).toBe(false);
  });

  it('没设上限的预算（null）不算拖累', () => {
    expect(hasRoomToContinue(usage({ steps: 500, maxSteps: null }))).toBe(true);
    expect(hasRoomToContinue(usage({ tokens: 9_000_000, maxTokens: null }))).toBe(true);
    expect(hasRoomToContinue(usage({ steps: 18 }))).toBe(false); // 前提：有上限的那一维仍然管用
  });

  it('上限写 0（平台里"0 = 无上限"的写法）同样不算拖累', () => {
    expect(hasRoomToContinue(usage({ steps: 500, maxSteps: 0 }))).toBe(true);
    expect(hasRoomToContinue(usage({ tokens: 9_000_000, maxTokens: 0 }))).toBe(true);
  });
});

describe('未完成事项续跑', () => {
  it('列了未完成事项、预算还有富余 → 打回继续做；做完的答案才是最终答案', async () => {
    const llm = new ScriptedLLM([{ stopReason: 'end', content: WITH_SECTION }, toolRound('c1'), { stopReason: 'end', content: DONE }]);
    const { loop, events } = harness(llm);
    const r = await loop.run();

    expect(count(events, 'loop.unfinished_rejected')).toBe(1);
    expect(r.status).toBe('completed');
    expect(r.finalContent).toBe(DONE);
    // 打回的话说清了：接着做，而不是重写清单（messages 是循环里那份的引用，取最终状态里找）
    const pushback = r.messages.find(m => m.content.includes('UNFINISHED WORK'))!;
    expect(pushback.role).toBe('user');
    expect(pushback.content).toContain('未完成事项');
    expect(pushback.content).toContain('do it now');
    expect(pushback.content).toContain('truly blocked');
  });

  it('步数快用完 → 不打回，诚实清单照常交付', async () => {
    const llm = new ScriptedLLM([toolRound('a'), { stopReason: 'end', content: WITH_SECTION }]);
    const { loop, events } = harness(llm, { budget: { maxSteps: 2 } });
    const r = await loop.run();
    expect(r.messages.some(m => m.content.includes('UNFINISHED WORK'))).toBe(false); // 没有打回
    expect(count(events, 'loop.unfinished_rejected')).toBe(0);
    expect(r.finalContent).toBe(WITH_SECTION);
  });

  it('token 快用完 → 不打回', async () => {
    const llm = new ScriptedLLM([
      { stopReason: 'tool_use', toolCalls: [toolCall('a', 'echo')], content: '', usage: { inputTokens: 950, outputTokens: 40 } },
      { stopReason: 'end', content: WITH_SECTION },
    ]);
    const { loop, events } = harness(llm, { budget: { maxSteps: 50, maxTokens: 1000 } });
    const r = await loop.run();
    expect(r.status).toBe('completed'); // 前提：是正常收尾（不是预算用尽的收尾）
    expect(count(events, 'loop.unfinished_rejected')).toBe(0);
    expect(llm.calls).toHaveLength(2);
  });

  it('连续三次都列 → 最多打回 2 次，第 3 次放行并留事件', async () => {
    const llm = new ScriptedLLM([{ stopReason: 'end', content: WITH_SECTION }, { stopReason: 'end', content: WITH_SECTION }, { stopReason: 'end', content: WITH_SECTION }]);
    const { loop, events } = harness(llm);
    const r = await loop.run();
    expect(count(events, 'loop.unfinished_rejected')).toBe(2);
    expect(count(events, 'loop.unfinished_forced_pass')).toBe(1);
    expect(r.status).toBe('completed');
    expect(r.finalContent).toBe(WITH_SECTION);
    expect(llm.calls).toHaveLength(3);
  });

  it('没列未完成事项 → 照常结束，不多一次调用', async () => {
    const llm = new ScriptedLLM([{ stopReason: 'end', content: DONE }]);
    const { loop, events } = harness(llm);
    const r = await loop.run();
    expect(r.finalContent).toBe(DONE);
    expect(llm.calls).toHaveLength(1);
    expect(count(events, 'loop.unfinished_rejected')).toBe(0);
  });

  it('关掉收工门（qualityGate: false）→ 不打回', async () => {
    const llm = new ScriptedLLM([{ stopReason: 'end', content: WITH_SECTION }]);
    const { loop, events } = harness(llm, { extra: { qualityGate: false } });
    const r = await loop.run();
    expect(r.finalContent).toBe(WITH_SECTION);
    expect(count(events, 'loop.unfinished_rejected')).toBe(0);
  });

  it('系统提示：诚实汇报照旧，并要求先做完还能做的', async () => {
    const llm = new ScriptedLLM([{ stopReason: 'end', content: DONE }]);
    await harness(llm).loop.run();
    const system = String(llm.calls[0].system ?? '');
    expect(system).toContain('"未完成事项" section'); // 诚实汇报这条规则还在
    expect(system).toContain('never paper over');
    expect(system).toContain('list only what is truly blocked');
  });
});

describe('子任务里同样生效', () => {
  it('子任务列了未完成事项、步数还有富余 → 子循环被打回，带回的是补做完的答案', async () => {
    const llm = new ScriptedLLM([{ stopReason: 'end', content: WITH_SECTION }, { stopReason: 'end', content: '子任务：补完了' }]);
    const events: any[] = [];
    const tool = makeSpawnTool({
      llm,
      baseTools: [echoTool()],
      depth: 0,
      maxDepth: 2,
      spawnCounter: { count: 0 },
      maxSpawnsPerRun: 8,
      subBudget: { defaultSteps: 5, defaultTokens: 50000, maxSteps: 10, maxTokens: 100000 },
    });
    const r = await tool.invoke({ goal: '子任务' }, makeToolContext({ runId: 'run-t', emit: ev => events.push(ev) }));

    expect(events.filter(e => e.type === 'loop.unfinished_rejected')).toHaveLength(1); // 前提：子循环确实被打回了一次
    expect((r.data as any).finalContent).toBe('子任务：补完了');
    expect((r.data as any).status).toBe('completed');
  });
});

describe('unfinishedPushback — 打回时说的话', () => {
  it('带上预算用量、剩余次数和下一步', () => {
    const text = unfinishedPushback({ steps: 10, maxSteps: null, tokens: 120000, maxTokens: null }, 2);
    expect(text).toContain('2 chance');
    expect(text).toContain('no step cap');
    expect(text).toContain('do it now');
    const finite = unfinishedPushback({ steps: 18, maxSteps: 20, tokens: 60000, maxTokens: 100000 }, 1);
    expect(finite).toContain('18 of 20 steps');
    expect(finite).toContain('60%');
    expect(finite).toContain('1 chance');
    const zeroCap = unfinishedPushback({ steps: 10, maxSteps: 0, tokens: 120000, maxTokens: 0 }, 2);
    expect(zeroCap).toContain('no step cap');
    expect(zeroCap).toContain('no token cap');
  });
});
