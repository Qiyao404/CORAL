import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { ChatRequest, ChatResponse } from '../../providers/types.js';

/**
 * B7 · 派工双编号 + 失败三次熔断（2026-12-30，派工结算规则）
 *
 *  · 派工编号：每次派工一个编号，队友的生命周期事件（派出 / 开始 / 完成 / 失败）都带上；一次派工只允许落定一次——
 *    重复或陈旧的落定直接忽略。修复前完成 / 失败事件会记两条（名册发一条、派工处再发一条），按事件数统计队友结果会翻倍。
 *  · 熔断：同一个目标连续失败 3 次，再派同一目标直接拒（TEAM_CIRCUIT_BROKEN）并说明该怎么办；team_spawn 与 agent_spawn
 *    共用这一本账；换个目标照常；成功一次就清零；被取消不算目标失败。
 *    （真实库：派生调用 272 次、失败 120 次；同一目标连续失败最多 2 次——离 3 次一步之遥）
 */

const tmp = mkdtempSync(join(tmpdir(), 'coral-dispatch-'));
process.env.DATABASE_PATH = join(tmp, 'dispatch.db');
process.env.MEMORY_DIR = join(tmp, 'memory');
process.env.SKILLS_DIR = join(tmp, 'skills');
mkdirSync(process.env.MEMORY_DIR!, { recursive: true });
mkdirSync(process.env.SKILLS_DIR!, { recursive: true });

const { TeamService, TEAM_CIRCUIT_BREAK_FAILURES } = await import('../team-service.js');
const { RunEngine } = await import('../run-engine.js');
const { RunStore } = await import('../../store/run-store.js');
const { RunEventStore } = await import('../../store/run-event-store.js');
const { CheckpointStore } = await import('../../store/checkpoint-store.js');
const { FilesystemSkillRegistry } = await import('../../skill-runtime/filesystem-registry.js');
const { SkillExecutor } = await import('../../skill-runtime/skill-executor.js');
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
async function waitTerminal(store: InstanceType<typeof RunStore>, runId: string, ms = 10000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (['completed', 'failed', 'cancelled'].includes(store.get(runId)?.status ?? '')) { await sleep(250); return store.get(runId)!; }
    await sleep(20);
  }
  throw new Error(`任务没有进入终态（当前 ${store.get(runId)?.status}）`);
}

/** 路由式脚本桩：主循环按脚本走；子代理 / 队友一律"失败"（模型报错） */
function failingChildrenLLM(mainScript: Array<Partial<ChatResponse>>) {
  let n = 0;
  return {
    async chat(req: ChatRequest): Promise<ChatResponse> {
      const sys = String(req.system ?? '');
      if (sys.includes('You are a SUB-AGENT') || sys.includes('You are teammate')) throw new Error('模拟：子代理模型报错');
      const r = mainScript[Math.min(n++, mainScript.length - 1)] ?? {};
      return { content: r.content ?? '', toolCalls: r.toolCalls ?? [], usage: r.usage ?? { inputTokens: 10, outputTokens: 5 }, stopReason: r.toolCalls?.length ? 'tool_use' : 'end' } as ChatResponse;
    },
    async complete() { return { content: '（测试摘要器）' }; },
    isDemoMode: () => false,
  };
}

function makeEngine(llm: any) {
  const stores = { runStore: new RunStore(), eventStore: new RunEventStore(), checkpointStore: new CheckpointStore() };
  const engine = new RunEngine({ llm, skillRegistry, skillExecutor, ...stores } as any);
  return { engine, ...stores };
}
const call = (id: string, name: string, input: any) => ({ id, name, input });
const eventsOf = (store: InstanceType<typeof RunEventStore>, runId: string) => store.listByRun(runId, 0, 2000);

describe('TeamService · 一次派工只落定一次', () => {
  it('每个队友的生命周期事件都带派工编号；重复或陈旧的落定被忽略——不发第二条事件、不重复记账', () => {
    const events: Array<{ type: string; payload: Record<string, any> }> = [];
    const team = new TeamService('r_once', ev => events.push(ev as any));
    const d1 = team.registerTeammate('scout', 'mate-scout-1', '找 X');
    const d2 = team.registerTeammate('scout2', 'mate-scout-2', '找 Y');
    expect(d1).toBe('d1');
    expect(d2).toBe('d2');
    expect(events.filter(e => e.type === 'team.teammate_started').map(e => e.payload.dispatchId)).toEqual(['d1', 'd2']);

    const result = { status: 'completed', finalContent: 'ok', tokensIn: 100, tokensOut: 10 };
    // 队友还在跑：拿一个对不上的派工编号来落定，必须被拒（这一步只靠编号核对这一道防护）
    expect(team.settleTeammate('scout', 'failed', { status: 'failed', finalContent: 'stale' }, 'd0')).toBe(false);
    expect(team.getTeammate('scout')?.status).toBe('running');
    expect(team.settleTeammate('scout', 'completed', result, d1)).toBe(true);
    expect(team.settleTeammate('scout', 'completed', result, d1)).toBe(false); // 重复落定
    const settled = events.filter(e => e.type === 'team.teammate_completed' || e.type === 'team.teammate_failed');
    expect(settled).toHaveLength(1);
    expect(settled[0].payload).toMatchObject({ name: 'scout', agentId: 'mate-scout-1', dispatchId: 'd1', status: 'completed', tokensIn: 100, tokensOut: 10 });
    expect(team.teamUsage().usedTokens).toBe(110);
    expect(team.getTeammate('scout')?.status).toBe('completed');
  });
});

describe('熔断 · 同一目标连续失败三次', () => {
  const goal = '抓取 https://example.com/x 并摘要';
  it('达到上限后再派同一目标被拒并说明；只报一次 team.circuit_broken；换个目标照常', () => {
    const events: Array<{ type: string; payload: Record<string, any> }> = [];
    const team = new TeamService('r_break', ev => events.push(ev as any));
    expect(TEAM_CIRCUIT_BREAK_FAILURES).toBe(3);
    for (const name of ['a1', 'a2']) {
      const d = team.registerTeammate(name, `mate-${name}`, goal);
      team.settleTeammate(name, 'failed', { status: 'failed', finalContent: 'boom' }, d, { error: 'boom' });
    }
    expect(team.checkSpawnCircuit(goal).ok).toBe(true); // 两次还没到
    const d3 = team.registerTeammate('a3', 'mate-a3', `  ${goal.toUpperCase()}  `); // 大小写、首尾空白不算"不同目标"
    expect(team.checkSpawnCircuit(goal).ok).toBe(true); // 派出去了还没失败
    expect(team.settleTeammate('a3', 'failed', { status: 'failed', finalContent: 'boom' }, d3, { error: 'boom' })).toBe(true);

    const verdict = team.checkSpawnCircuit('抓取 https://example.com/x 并摘要 ');
    expect(verdict).toMatchObject({ ok: false, code: 'TEAM_CIRCUIT_BROKEN', failures: 3 });
    expect((verdict as any).reason).toContain('不要再原样重派');
    expect(events.filter(e => e.type === 'team.circuit_broken')).toHaveLength(1);
    expect(events.find(e => e.type === 'team.circuit_broken')!.payload).toMatchObject({ failures: 3, goalPreview: goal });
    expect(team.checkSpawnCircuit('另一个目标').ok).toBe(true);
    // 名册里那三条失败事件带错误说明（模型经 team_wait 能看到为什么）
    expect(events.filter(e => e.type === 'team.teammate_failed').map(e => e.payload.error)).toEqual(['boom', 'boom', 'boom']);
  });

  it('成功一次就清零；被取消不算目标失败', () => {
    const team = new TeamService('r_reset', () => {});
    const fail = (name: string) => team.settleTeammate(name, 'failed', { status: 'failed', finalContent: 'boom' }, team.registerTeammate(name, `mate-${name}`, goal));
    fail('b1');
    fail('b2');
    expect(team.checkSpawnCircuit(goal).ok).toBe(true); // 连败 2 次：还没到
    // 第 3 个队友被取消（不是目标做不成）：熔断必须还开着——取消要是被算成失败，这里就断了
    team.settleTeammate('b3', 'failed', { status: 'cancelled', finalContent: '' }, team.registerTeammate('b3', 'mate-b3', goal));
    expect(team.checkSpawnCircuit(goal).ok).toBe(true);
    fail('b4');
    expect(team.checkSpawnCircuit(goal).ok).toBe(false); // 第 3 次真失败：断
    // 一次成功就清零
    team.settleTeammate('b5', 'completed', { status: 'completed', finalContent: 'ok' }, team.registerTeammate('b5', 'mate-b5', goal));
    expect(team.checkSpawnCircuit(goal).ok).toBe(true);
  });
});

describe('真工具 · team_spawn 与 agent_spawn 共用熔断器；一个队友只落定一次', () => {
  it('team_spawn：返回值带派工编号；队友失败时只记一条 team.teammate_failed（带编号与错误）', async () => {
    const llm = failingChildrenLLM([
      { toolCalls: [call('c1', 'team_spawn', { name: 'w1', goal: '会失败的目标' })] },
      { toolCalls: [call('c2', 'team_wait', { agents: ['w1'] })] },
      { content: '收工' },
    ]);
    const { engine, runStore, eventStore } = makeEngine(llm);
    const { runId } = engine.startRun({ goal: '派一个会失败的队友' });
    const run = await waitTerminal(runStore, runId);
    expect(run.status).toBe('completed'); // 前提：主循环跑完了
    const events = eventsOf(eventStore, runId);
    const spawnDone = events.find(e => e.type === 'tool.call_completed' && e.payload.tool === 'team_spawn');
    expect(spawnDone, 'team_spawn 应当成功返回').toBeDefined();
    const started = events.find(e => e.type === 'team.teammate_started');
    expect(started?.payload.dispatchId).toBe('d1');
    const failed = events.filter(e => e.type === 'team.teammate_failed');
    expect(failed).toHaveLength(1); // 修复前：两条
    expect(failed[0].payload).toMatchObject({ name: 'w1', dispatchId: 'd1', status: 'failed' });
    expect(String(failed[0].payload.error)).toContain('模拟');
  });

  it('team_spawn：同一目标连败三次后，第 4 次原样重派被拒（TEAM_CIRCUIT_BROKEN），并留下一条 team.circuit_broken', async () => {
    const sameGoal = '调研同一个站点';
    const llm = failingChildrenLLM([
      { toolCalls: [call('c1', 'team_spawn', { name: 'w1', goal: sameGoal })] },
      { toolCalls: [call('c2', 'team_spawn', { name: 'w2', goal: sameGoal })] },
      { toolCalls: [call('c3', 'team_spawn', { name: 'w3', goal: sameGoal })] },
      { toolCalls: [call('c4', 'team_wait', { agents: ['w1', 'w2', 'w3'] })] },
      { toolCalls: [call('c5', 'team_spawn', { name: 'w4', goal: sameGoal })] },
      { content: '收工' },
    ]);
    const { engine, runStore, eventStore } = makeEngine(llm);
    const { runId } = engine.startRun({ goal: '反复重派同一个目标' });
    await waitTerminal(runStore, runId);
    const events = eventsOf(eventStore, runId);
    expect(events.filter(e => e.type === 'team.teammate_failed')).toHaveLength(3); // 前提：三次都真的失败了
    const fourth = events.find(e => e.type === 'tool.call_failed' && e.payload.tool === 'team_spawn');
    expect(fourth?.payload.error).toMatchObject({ code: 'TEAM_CIRCUIT_BROKEN', retryable: false });
    expect(String(fourth?.payload.error.message)).toContain('不要再原样重派');
    expect(events.filter(e => e.type === 'team.circuit_broken')).toHaveLength(1);
    expect(events.some(e => e.type === 'team.teammate_started' && e.payload.name === 'w4')).toBe(false); // 没真的派出去
  });

  it('agent_spawn：同一目标连败三次后，第 4 次同样被拒（与 team_spawn 共用一本账）', async () => {
    const sameGoal = '同步子任务：读同一个文件';
    const llm = failingChildrenLLM([
      { toolCalls: [call('c1', 'agent_spawn', { goal: sameGoal })] },
      { toolCalls: [call('c2', 'agent_spawn', { goal: sameGoal })] },
      { toolCalls: [call('c3', 'agent_spawn', { goal: sameGoal })] },
      { toolCalls: [call('c4', 'agent_spawn', { goal: sameGoal })] },
      { content: '收工' },
    ]);
    const { engine, runStore, eventStore } = makeEngine(llm);
    const { runId } = engine.startRun({ goal: '反复重派同一个同步子任务' });
    await waitTerminal(runStore, runId);
    const events = eventsOf(eventStore, runId);
    const failures = events.filter(e => e.type === 'tool.call_failed' && e.payload.tool === 'agent_spawn');
    expect(events.filter(e => e.type === 'subagent.failed')).toHaveLength(3); // 前提：三个子代理真的失败了
    expect(failures.map(e => e.payload.error.code)).toEqual(['SUBAGENT_FAILED', 'SUBAGENT_FAILED', 'SUBAGENT_FAILED', 'TEAM_CIRCUIT_BROKEN']);
  });
});
