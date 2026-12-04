import { describe, it, expect } from 'vitest';
import { AgentLoop, type AgentLoopOptions, type LoopEvent } from '../agent-loop.js';
import { TeamService, type TeamMessage } from '../team-service.js';
import { makeTeamSpawnTool } from '../../tools/builtin/spawn.js';
import { makeTeamSendTool } from '../../tools/builtin/team.js';
import type { ChatRequest, ChatResponse } from '../../providers/types.js';
import type { Tool } from '../../tools/types.js';
import { toolOk, makeToolContext } from '../../tools/types.js';

/**
 * 队友消息的"送达"语义（2026-12-04）。
 * 历史数据：73 条入队、62 条送达、11 条没送达——8 条是发给已经收工的队友（回执却写"已入队"），
 * 3 条是队友在写最终回答的那一步里到达、收工前没来得及读。两种此前都是静默丢失。
 */

const call = (id: string, name: string, input: any) => ({ id, name, input });
const echo: Tool = {
  name: 'echo', description: 'echo', inputSchema: { type: 'object' },
  source: 'builtin', permission: 'auto',
  invoke: async (input: any) => toolOk({ echoed: input }),
};

/** 按请求系统提示区分主循环 / teammate，各自走脚本 */
class RoutingLLM {
  mainCalls: ChatRequest[] = [];
  teammateCalls: ChatRequest[] = [];
  mainScript: Array<Partial<ChatResponse>> = [];
  teammateScript: Array<Partial<ChatResponse>> = [];
  async chat(req: ChatRequest): Promise<ChatResponse> {
    const isTeammate = (req.system ?? '').includes('You are teammate');
    const list = isTeammate ? this.teammateCalls : this.mainCalls;
    const script = isTeammate ? this.teammateScript : this.mainScript;
    list.push(req);
    const item = script[Math.min(list.length - 1, script.length - 1)];
    return {
      content: item?.content ?? '',
      toolCalls: item?.toolCalls ?? [],
      usage: item?.usage ?? { inputTokens: 10, outputTokens: 5 },
      stopReason: item?.stopReason ?? 'end',
    };
  }
}

function baseOptions(over: Partial<AgentLoopOptions>): AgentLoopOptions {
  return {
    runId: 'run-it',
    agentId: 'main',
    goal: 'goal',
    tools: [echo],
    budget: { maxSteps: 20, maxTokens: 1_000_000 },
    signal: new AbortController().signal,
    onEvent: () => {},
    ...over,
  } as AgentLoopOptions;
}

const spawnDeps = (team: TeamService, llm: any) => ({
  llm, baseTools: [echo] as Tool[], depth: 0, team,
  subBudget: { defaultSteps: 3, defaultTokens: 5000, maxSteps: 5, maxTokens: 10000 },
});

/** team_wait 用真实 TeamService.wait 轮询 */
function waitTool(team: TeamService): Tool {
  return {
    name: 'team_wait', description: 'wait', inputSchema: { type: 'object' },
    source: 'builtin', permission: 'auto',
    invoke: async (input: any) => {
      const handles = await team.wait([String(input.agents[0])], 5000);
      const h = handles[0];
      return toolOk({ results: [{ name: h.name, status: h.status, finalContent: h.result?.finalContent ?? '' }] });
    },
  };
}

const settleRunning = (team: TeamService, name: string, agentId: string) => {
  team.claimName(name);
  team.registerTeammate(name, agentId);
};

describe('TeamService.send — 收件人已经收工', () => {
  it('发给已完成的队友 → 明确报错，不入队、不留入队事件（此前回"已入队"，但再没有人会取）', () => {
    const events: Array<{ type: string }> = [];
    const team = new TeamService('run-x', ev => events.push(ev));
    settleRunning(team, 'scout', 'mate-1');
    team.settleTeammate('scout', 'completed', { status: 'completed', finalContent: 'done' });

    const r = team.send('main', 'scout', '还在吗');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain('已收工');
    expect(team.drain('mate-1')).toEqual([]);
    expect(events.filter(e => e.type === 'team.message_queued')).toHaveLength(0);
  });

  it('发给失败的队友同样报错，并带上对方的状态', () => {
    const team = new TeamService('run-x', () => {});
    settleRunning(team, 'scout', 'mate-1');
    team.settleTeammate('scout', 'failed', { status: 'crashed', finalContent: '' });
    const r = team.send('main', 'scout', '还在吗');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain('crashed');
  });

  it('在岗队友照常入队（不误伤）', () => {
    const team = new TeamService('run-x', () => {});
    settleRunning(team, 'scout', 'mate-1');
    expect(team.send('main', 'scout', '去查 X').ok).toBe(true);
    expect(team.drain('mate-1').map(m => m.content)).toEqual(['去查 X']);
  });
});

describe('team_send 工具 — 收件人已经收工', () => {
  it('返回 TEAM_RECIPIENT_FINISHED：模型看得到原因与下一步（取结论 / 重新派出），不再是"已入队"', async () => {
    const team = new TeamService('run-x', () => {});
    settleRunning(team, 'scout', 'mate-1');
    team.settleTeammate('scout', 'completed', { status: 'completed', finalContent: 'done' });
    const send = makeTeamSendTool(team, 'main');

    const r = await send.invoke({ to: 'scout', content: '还在吗' }, makeToolContext());
    expect(r.ok).toBe(false);
    expect(r.error?.code).toBe('TEAM_RECIPIENT_FINISHED');
    expect(r.error?.message).toContain('team_wait');
  });
});

/**
 * 收尾漏窗口：队友循环在给出最终回答前会"最后看一眼邮箱"，但那一眼之后还有写存档等收尾动作
 * （实测 5 秒到 1 分钟），这期间到达的消息此前既不送达也不留痕。
 * 这个子类在"最后一眼"（队友邮箱第二次被排空成空）之后立刻投进一条消息。
 */
class LateQueueTeam extends TeamService {
  late: TeamMessage | null = null;
  private emptyDrains = new Map<string, number>();
  drain(agentId: string): TeamMessage[] {
    const out = super.drain(agentId);
    if (out.length === 0 && agentId !== 'main') {
      const n = (this.emptyDrains.get(agentId) ?? 0) + 1;
      this.emptyDrains.set(agentId, n);
      if (this.late && n === 2) {
        const late = this.late;
        this.late = null;
        queueMicrotask(() => { super.send(late.from, 'scout', late.content); });
      }
    }
    return out;
  }
}

describe('队友收工时还没读到的消息', () => {
  it('正常收工：附在它的最终回答里带给主循环（team_wait 能看到），并留 team.message_undelivered 事件', async () => {
    const llm = new RoutingLLM();
    const events: LoopEvent[] = [];
    const team = new LateQueueTeam('run-it', () => {});
    team.late = { from: 'main', content: '还需要补充吗', ts: Date.now() };

    const teamSpawn = makeTeamSpawnTool(spawnDeps(team, llm));
    llm.mainScript = [
      { stopReason: 'tool_use', toolCalls: [call('c1', 'team_spawn', { name: 'scout', goal: 'find X' })], content: '' },
      { stopReason: 'tool_use', toolCalls: [call('c2', 'team_wait', { agents: ['scout'] })], content: '' },
      { content: 'final done', stopReason: 'end' },
    ];
    llm.teammateScript = [{ content: 'answer-42', stopReason: 'end' }];

    const result = await new AgentLoop(llm, baseOptions({
      tools: [echo, teamSpawn, waitTool(team)],
      onEvent: e => events.push(e),
    })).run();

    expect(result.status).toBe('completed');
    // 前提：这条消息确实落在"最后一眼"之后（没被正常送达）
    expect(team.late).toBeNull();
    expect(events.filter(e => e.type === 'team.message_delivered')).toHaveLength(0);

    const scout = team.getTeammate('scout')!;
    expect(scout.status).toBe('completed');
    const finalContent = scout.result?.finalContent ?? '';
    expect(finalContent).toContain('answer-42');
    expect(finalContent).toContain('还需要补充吗');
    expect(finalContent).toContain('[来自 main] 还需要补充吗');
    const noted = events.filter(e => e.type === 'team.message_undelivered');
    expect(noted).toHaveLength(1);
    expect(noted[0].payload).toMatchObject({ name: 'scout', from: 'main', chars: '还需要补充吗'.length });
    // 邮箱已清空：team_send 再发给它会被直接拒绝
    expect(team.send('main', 'scout', '再问一句').ok).toBe(false);
  });

  it('失败收工：没收到的消息只留痕（不拼进错误信息），也不重复记两次', async () => {
    let failMate: (err: Error) => void = () => {};
    const matePending = new Promise<ChatResponse>((_res, rej) => { failMate = rej; });
    const llm: any = {
      mainCalls: [] as ChatRequest[],
      mainScript: [
        { stopReason: 'tool_use', toolCalls: [call('c1', 'team_spawn', { name: 'scout', goal: 'find X' })], content: '' },
        { stopReason: 'tool_use', toolCalls: [call('c2', 'team_send', { to: 'scout', content: '补充：只要全年数据' })], content: '' },
        { stopReason: 'tool_use', toolCalls: [call('c3', 'failmate', {})], content: '' },
        { content: 'final done', stopReason: 'end' },
      ],
      async chat(req: ChatRequest) {
        if ((req.system ?? '').includes('You are teammate')) return matePending;
        this.mainCalls.push(req);
        const item = this.mainScript[this.mainCalls.length - 1];
        return { content: item?.content ?? '', toolCalls: item?.toolCalls ?? [], usage: { inputTokens: 10, outputTokens: 5 }, stopReason: item?.stopReason ?? 'end' };
      },
    };
    const events: LoopEvent[] = [];
    // 这条用例要断言"消息确实入队了"：TeamService 自己发出的事件也接进事件流
    const team = new TeamService('run-it', ev => events.push(ev as LoopEvent));
    const teamSpawn = makeTeamSpawnTool(spawnDeps(team, llm));
    const teamSend = makeTeamSendTool(team, 'main');
    const failmate: Tool = {
      name: 'failmate', description: '让 teammate 的模型调用报错', inputSchema: { type: 'object' },
      source: 'builtin', permission: 'auto',
      invoke: async () => {
        failMate(new Error('模型调用失败'));
        await new Promise(r => setTimeout(r, 200));
        return toolOk({ failed: true });
      },
    };

    const result = await new AgentLoop(llm, baseOptions({
      tools: [echo, teamSpawn, teamSend, failmate],
      onEvent: e => events.push(e),
    })).run();
    await new Promise(r => setTimeout(r, 100));

    expect(result.status).toBe('completed');
    const scout = team.getTeammate('scout')!;
    expect(scout.status).toBe('failed');
    expect(scout.result?.finalContent ?? '').not.toContain('只要全年数据');
    // 前提：消息确实发到了它的邮箱
    expect(events.map(e => e.type)).toContain('team.message_queued');
    // 留痕恰好一次：循环自己的失败路径会取走并记 loop.inbox_undelivered，
    // 落定时的补取不能再记一遍（也不该一条都不记）
    const noted = events.filter(e => e.type === 'team.message_undelivered' || e.type === 'loop.inbox_undelivered');
    expect(noted.map(e => e.type)).toContain('loop.inbox_undelivered');
    expect(noted).toHaveLength(1);
    expect(team.drain(scout.agentId)).toEqual([]);
  });
});
