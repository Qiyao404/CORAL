import { describe, it, expect } from 'vitest';
import { AgentLoop, type AgentLoopOptions, type LoopEvent } from '../agent-loop.js';
import { timeContextNote, shouldRefreshTimeContext, TIME_CONTEXT_MIN_INTERVAL_MS } from '../time-context.js';
import type { ChatRequest, ChatResponse } from '../../providers/types.js';
import { toolOk, type Tool } from '../../tools/types.js';

/**
 * 时间提醒（2026-12-17）：模型此前不知道"今天几号、这个任务跑了多久"——系统提示里没有日期。
 * 现在以 [system] 注记的形式告诉它：第一次调用前给一条，之后满 10 分钟或跨了一天再刷新一条。
 * 不写进系统提示：系统提示是前缀缓存的开头，日期一变整段缓存作废；注记追加在消息末尾，不动前缀。
 * 由 run-engine 注入开启（生产路径）；纯内核缺省不开——历史消息序列不变。
 */

const TZ = 'Asia/Shanghai';
const T0 = new Date('2026-12-17T01:00:00.000Z');          // 上海时间 12-17 09:00，星期四
const MIN = 60_000;

class ScriptedLLM {
  calls: ChatRequest[] = [];
  constructor(
    private script: Array<Partial<ChatResponse>>,
    /** 每次调用结束之后回调（测试在这里拨动假时钟：下一步的循环顶部读到的就是新时间） */
    private afterCall?: (callIndex: number) => void,
  ) {}
  async chat(req: ChatRequest): Promise<ChatResponse> {
    this.calls.push({ ...req, messages: req.messages.map(m => ({ ...m })) });
    const index = this.calls.length - 1;
    this.afterCall?.(index);
    const item = this.script[Math.min(index, this.script.length - 1)];
    return {
      content: item?.content ?? 'done',
      toolCalls: item?.toolCalls ?? [],
      usage: item?.usage ?? { inputTokens: 10, outputTokens: 5 },
      stopReason: item?.stopReason ?? 'end',
    };
  }
}

const noop: Tool = {
  name: 'noop', description: 'does nothing', inputSchema: { type: 'object', properties: {} },
  source: 'builtin', permission: 'auto', invoke: async () => toolOk({ ok: true }),
};
const call = (id: string) => ({ id, name: 'noop', arguments: {} });
const THREE_STEPS_THEN_DONE: Array<Partial<ChatResponse>> = [
  { stopReason: 'tool_use', toolCalls: [call('c1')], content: '' },
  { stopReason: 'tool_use', toolCalls: [call('c2')], content: '' },
  { stopReason: 'tool_use', toolCalls: [call('c3')], content: '' },
  { content: '好了' },
];
const timeNotes = (req: ChatRequest) => req.messages.filter(m => m.content.startsWith('[system] Time context'));
const last = (req: ChatRequest) => req.messages[req.messages.length - 1];

function opts(over: Partial<AgentLoopOptions>): AgentLoopOptions {
  return {
    runId: 'run-time', agentId: 'main', goal: '查一下这周的情况',
    tools: [noop], budget: { maxSteps: 10, maxTokens: 1_000_000 },
    signal: new AbortController().signal, onEvent: () => {},
    timeZone: TZ,
    ...over,
  } as AgentLoopOptions;
}

/** 假时钟：每次模型调用结束之后前进 stepMs */
function clockStepping(start: Date, stepMs: number) {
  const clock = { now: start };
  return { clock, afterCall: () => { clock.now = new Date(clock.now.getTime() + stepMs); }, now: () => clock.now };
}

describe('time-context：注记文本', () => {
  it('带日期、时间、星期、时区；任务刚开始时不说"跑了多久"', () => {
    expect(timeContextNote(T0, T0, TZ)).toBe('[system] Time context: it is now 2026-12-17 09:00 (Thursday, timezone Asia/Shanghai).');
  });

  it('跑了一阵之后带上已经过去的分钟数；不足一分钟不报', () => {
    expect(timeContextNote(new Date(T0.getTime() + 42 * MIN), T0, TZ))
      .toBe('[system] Time context: it is now 2026-12-17 09:42 (Thursday, timezone Asia/Shanghai); 42 minutes have elapsed since this task started.');
    expect(timeContextNote(new Date(T0.getTime() + 1 * MIN), T0, TZ)).toContain('; 1 minute has elapsed');
    expect(timeContextNote(new Date(T0.getTime() + 59_000), T0, TZ)).not.toContain('elapsed');
  });

  it('时区决定日期与星期：同一时刻在另一个时区是另一个日期', () => {
    const at = new Date('2026-12-17T18:30:00.000Z');   // 上海 12-18 02:30（星期五）；纽约 12-17 13:30（星期四）
    expect(timeContextNote(at, at, TZ)).toContain('2026-12-18 02:30 (Friday');
    expect(timeContextNote(at, at, 'America/New_York')).toContain('2026-12-17 13:30 (Thursday');
  });

  it('午夜写成 00:00，不写成 24:00', () => {
    const midnight = new Date('2026-12-17T16:00:00.000Z');   // 上海 12-18 00:00
    expect(timeContextNote(midnight, midnight, TZ)).toContain('2026-12-18 00:00');
  });
});

describe('time-context：什么时候刷新', () => {
  it('满 10 分钟才刷新', () => {
    expect(shouldRefreshTimeContext(T0, new Date(T0.getTime() + TIME_CONTEXT_MIN_INTERVAL_MS - 1), TZ)).toBe(false);
    expect(shouldRefreshTimeContext(T0, new Date(T0.getTime() + TIME_CONTEXT_MIN_INTERVAL_MS), TZ)).toBe(true);
  });

  it('跨了一天立刻刷新；"跨天"按给定的时区算', () => {
    const beforeMidnight = new Date('2026-12-17T15:58:00.000Z');   // 上海 23:58
    const afterMidnight = new Date('2026-12-17T16:01:00.000Z');    // 上海第二天 00:01
    expect(shouldRefreshTimeContext(beforeMidnight, afterMidnight, TZ)).toBe(true);
    // 同样这 3 分钟，在纽约的时区里没有跨天、也不满 10 分钟 → 不刷新
    expect(shouldRefreshTimeContext(beforeMidnight, afterMidnight, 'America/New_York')).toBe(false);
  });

  it('时钟往回走（校时）不刷新', () => {
    expect(shouldRefreshTimeContext(T0, new Date(T0.getTime() - 5 * MIN), TZ)).toBe(false);
  });
});

describe('AgentLoop 的时间提醒', () => {
  it('开启：第一次调用的最后一条消息是时间注记；事件留痕；注记留在结果消息里（随检查点落库）', async () => {
    const llm = new ScriptedLLM([{ content: '好了' }]);
    const events: LoopEvent[] = [];
    const r = await new AgentLoop(llm, opts({ timeContext: true, now: () => T0, onEvent: e => events.push(e) })).run();
    expect(r.status).toBe('completed');
    // 前提：模型确实被调用了一次，目标确实在
    expect(llm.calls).toHaveLength(1);
    expect(llm.calls[0].messages.some(m => m.content === '查一下这周的情况')).toBe(true);
    expect(last(llm.calls[0]).role).toBe('user');
    expect(last(llm.calls[0]).content).toContain('2026-12-17 09:00 (Thursday, timezone Asia/Shanghai)');
    expect(r.messages.filter(m => m.content.startsWith('[system] Time context'))).toHaveLength(1);
    expect(events.filter(e => e.type === 'loop.time_context')).toEqual([
      { type: 'loop.time_context', payload: { agentId: 'main', at: T0.toISOString(), elapsedMs: 0 } },
    ]);
  });

  it('缺省不开：没有时间注记（对照组——纯内核的行为不变）', async () => {
    const llm = new ScriptedLLM([{ content: '好了' }]);
    const events: LoopEvent[] = [];
    await new AgentLoop(llm, opts({ now: () => T0, onEvent: e => events.push(e) })).run();
    expect(llm.calls).toHaveLength(1);
    expect(timeNotes(llm.calls[0])).toHaveLength(0);
    expect(events.some(e => e.type === 'loop.time_context')).toBe(false);
  });

  it('排在恢复指令之后（时间注记是模型调用前看到的最后一条）', async () => {
    const llm = new ScriptedLLM([{ content: '好了' }]);
    await new AgentLoop(llm, opts({
      timeContext: true, now: () => T0, recoveryNote: true,
      initialHistory: [{ role: 'user', content: '旧对话' }],
    })).run();
    const msgs = llm.calls[0].messages;
    expect(msgs[msgs.length - 2].content).toContain('SNAPSHOT, not the present');
    expect(msgs[msgs.length - 1].content).toContain('2026-12-17 09:00');
  });

  it('10 分钟以内跑了 4 步：只在开头给一条', async () => {
    const t = clockStepping(T0, 3 * MIN);
    const llm = new ScriptedLLM(THREE_STEPS_THEN_DONE, t.afterCall);
    const events: LoopEvent[] = [];
    await new AgentLoop(llm, opts({ timeContext: true, now: t.now, onEvent: e => events.push(e) })).run();
    expect(llm.calls).toHaveLength(4);
    expect(llm.calls.map(req => timeNotes(req).length)).toEqual([1, 1, 1, 1]);
    expect(events.filter(e => e.type === 'loop.time_context')).toHaveLength(1);
  });

  it('满 10 分钟：在下一次调用之前追加一条，排在最后、带上过去的分钟数', async () => {
    // 每步 6 分钟：09:00 开头一条 → 09:06（距上一条 6 分钟，不刷新）→ 09:12（12 分钟，刷新）→ 09:18（距上一条 6 分钟，不刷新）
    const t = clockStepping(T0, 6 * MIN);
    const llm = new ScriptedLLM(THREE_STEPS_THEN_DONE, t.afterCall);
    const events: LoopEvent[] = [];
    await new AgentLoop(llm, opts({ timeContext: true, now: t.now, onEvent: e => events.push(e) })).run();
    expect(llm.calls).toHaveLength(4);
    expect(llm.calls.map(req => timeNotes(req).length)).toEqual([1, 1, 2, 2]);
    expect(last(llm.calls[2]).content).toContain('2026-12-17 09:12');
    expect(last(llm.calls[2]).content).toContain('12 minutes have elapsed');
    expect(events.filter(e => e.type === 'loop.time_context')).toHaveLength(2);
    expect(events.filter(e => e.type === 'loop.time_context')[1].payload).toEqual({ agentId: 'main', at: new Date(T0.getTime() + 12 * MIN).toISOString(), elapsedMs: 12 * MIN });
  });

  it('跨了一天：即使不到 10 分钟也刷新', async () => {
    const t = clockStepping(new Date('2026-12-17T15:58:00.000Z'), 3 * MIN);   // 上海 23:58 开工
    const llm = new ScriptedLLM(THREE_STEPS_THEN_DONE, t.afterCall);
    await new AgentLoop(llm, opts({ timeContext: true, now: t.now })).run();
    expect(llm.calls).toHaveLength(4);
    expect(llm.calls.map(req => timeNotes(req).length)).toEqual([1, 2, 2, 2]);
    expect(last(llm.calls[1]).content).toContain('2026-12-18 00:01 (Friday');
  });
});
