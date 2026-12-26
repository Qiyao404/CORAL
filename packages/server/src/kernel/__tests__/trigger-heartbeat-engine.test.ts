import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'node:path';
import type { ChatRequest, Tool } from '../../types/index.js';

/**
 * 心跳触发走通生产路径（2026-12-25）：触发器带 sessionId → 到点不开新对话，续写这条会话；
 * 第二轮带着第一轮的上下文（run.started 的 continuedFrom 指向上一轮）。
 * 续写同一会话的任务不并发：会话里还有任务在跑（别的触发器 / 用户发起的）→ 到点也跳过。
 * 这里把触发器像服务启动时那样接在真的 RunEngine 上。
 */

const tmp = mkdtempSync(join(tmpdir(), 'coral-hb-engine-'));
process.env.DATABASE_PATH = join(tmp, 'hb-engine.db');
process.env.RUN_MAX_STEPS = '40';
process.env.RUN_MAX_TOKENS = '1000000';
process.env.MEMORY_DISTILL = 'false';

const { RunEngine } = await import('../run-engine.js');
const { RunStore } = await import('../../store/run-store.js');
const { RunEventStore } = await import('../../store/run-event-store.js');
const { CheckpointStore } = await import('../../store/checkpoint-store.js');
const { FilesystemSkillRegistry } = await import('../../skill-runtime/filesystem-registry.js');
const { SkillExecutor } = await import('../../skill-runtime/skill-executor.js');
const { TriggerService } = await import('../../services/trigger-service.js');
const { closeDb, getDb } = await import('../../store/index.js');

let skillRegistry: InstanceType<typeof FilesystemSkillRegistry>;
let skillExecutor: InstanceType<typeof SkillExecutor>;
beforeAll(async () => {
  const skillsDir = join(tmp, 'skills');
  mkdirSync(skillsDir, { recursive: true });
  skillRegistry = new FilesystemSkillRegistry(skillsDir);
  await skillRegistry.reloadAll();
  skillExecutor = new SkillExecutor(skillRegistry);
});
afterAll(() => {
  closeDb();
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
});

const tick: Tool = {
  name: 'tick', description: '记一步', inputSchema: { type: 'object' }, source: 'builtin', permission: 'auto',
  invoke: async () => ({ ok: true, data: {} }),
};
const turn = (n: number) => ({ content: '', toolCalls: [{ id: `c${n}`, name: 'tick', input: { n } }], usage: { inputTokens: 10, outputTokens: 5 }, stopReason: 'tool_use' });
const done = { content: '做完了', toolCalls: [], usage: { inputTokens: 10, outputTokens: 5 }, stopReason: 'end' };

/** 真 RunEngine + 像服务启动时那样接好的触发器。model(n) 给第 n 次模型调用的回答（可以等） */
function makeHeartbeat(model: (n: number) => any) {
  let n = 0;
  const runStore = new RunStore();
  const eventStore = new RunEventStore();
  const engine = new RunEngine({
    llm: {
      async chat(_req: ChatRequest): Promise<any> { return await model(++n); },
      async complete() { return { content: 'ok' }; },
      isDemoMode: () => false,
    } as any,
    skillRegistry, skillExecutor,
    runStore, eventStore, checkpointStore: new CheckpointStore(),
    mcpTools: () => [tick],
  });
  const triggers = new TriggerService();
  triggers.bind({
    startRun: async action => engine.startRun({
      goal: action.goal, workspaceId: action.workspaceId, unattended: true,
      ...(action.sessionId ? { sessionId: action.sessionId, continueSession: true } : {}),
    }),
    isRunActive: runId => engine.isRunActive(runId),
    isSessionActive: sessionId => engine.hasActiveRunInSession(sessionId),
  });
  const makeDue = (id: string) => getDb().prepare(`UPDATE schedules SET next_fire_at = ? WHERE id = ?`).run('2000-01-01T00:00:00.000Z', id);
  return { engine, triggers, runStore, eventStore, makeDue };
}
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
async function waitStatus(runStore: RunStore, runId: string, want: string[]) {
  for (let i = 0; i < 200 && !want.includes(runStore.get(runId)!.status); i++) await sleep(25);
  return runStore.get(runId)!.status;
}
const startedPayload = (eventStore: RunEventStore, runId: string) =>
  (eventStore.listByRun(runId, 0, 2000).find(e => e.type === 'run.started')?.payload ?? {}) as Record<string, unknown>;

describe('心跳：到点给同一个会话续推', () => {
  it('两次到点落在同一条会话里；第二轮带着第一轮的上下文（continuedFrom 指向第一轮）', async () => {
    let calls = 0;
    const hb = makeHeartbeat(() => (++calls % 3 === 0 ? done : turn(calls)));
    const trig = hb.triggers.create({ name: '周报', kind: 'interval', spec: '3600', action: { mode: 'free', goal: '接着上回的进度', sessionId: 'sess_hb' } }).schedule!;
    expect(trig).toBeTruthy(); // 前提：触发器建成了

    hb.makeDue(trig.id);
    expect(await hb.triggers.tick()).toBe(1);
    const first = hb.triggers.get(trig.id)!.last_run_id!;
    expect(await waitStatus(hb.runStore, first, ['completed'])).toBe('completed');
    expect(hb.runStore.get(first)!.session_id).toBe('sess_hb');
    expect(startedPayload(hb.eventStore, first).continuedFrom).toBeUndefined(); // 第一轮：这条会话里还没有可续的

    hb.makeDue(trig.id);
    expect(await hb.triggers.tick()).toBe(1);
    const second = hb.triggers.get(trig.id)!.last_run_id!;
    expect(second).not.toBe(first);
    expect(await waitStatus(hb.runStore, second, ['completed'])).toBe('completed');

    expect(hb.runStore.get(second)!.session_id).toBe('sess_hb'); // 同一条会话，不是新对话
    expect(startedPayload(hb.eventStore, second).continuedFrom).toBe(first); // 从第一轮续接
  });

  it('不带 sessionId 的触发器：任务不属于任何会话，每一轮都不续接上一轮', async () => {
    let calls = 0;
    const plain = makeHeartbeat(() => { calls++; return done; });
    const trig = plain.triggers.create({ name: '巡检', kind: 'interval', spec: '3600', action: { mode: 'free', goal: '独立任务' } }).schedule!;

    plain.makeDue(trig.id);
    await plain.triggers.tick();
    const first = plain.triggers.get(trig.id)!.last_run_id!;
    await waitStatus(plain.runStore, first, ['completed']);
    plain.makeDue(trig.id);
    await plain.triggers.tick();
    const second = plain.triggers.get(trig.id)!.last_run_id!;
    await waitStatus(plain.runStore, second, ['completed']);

    expect(plain.runStore.get(first)!.session_id ?? null).toBeNull(); // 不在任何会话里
    expect(plain.runStore.get(second)!.session_id ?? null).toBeNull();
    expect(startedPayload(plain.eventStore, second).continuedFrom).toBeUndefined();
    expect(startedPayload(plain.eventStore, first).continuedFrom).toBeUndefined();
  });
});

describe('续写同一会话的任务不并发', () => {
  it('会话里第一轮还在跑 → 另一个指向同一会话的触发器到点被跳过；空出来之后照常发射', async () => {
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    let calls = 0;
    const hb = makeHeartbeat(() => {
      calls++;
      if (calls === 2) return gate.then(() => done); // 第一轮卡在第二次模型调用上，直到放行
      return calls === 1 ? turn(1) : done;
    });
    const a = hb.triggers.create({ name: 'A', kind: 'interval', spec: '3600', action: { mode: 'free', goal: 'A 的跟进', sessionId: 'sess_busy' } }).schedule!;
    const b = hb.triggers.create({ name: 'B', kind: 'interval', spec: '3600', action: { mode: 'free', goal: 'B 的跟进', sessionId: 'sess_busy' } }).schedule!;
    const c = hb.triggers.create({ name: 'C', kind: 'interval', spec: '3600', action: { mode: 'free', goal: 'C 自己的事', sessionId: 'sess_quiet' } }).schedule!;

    hb.makeDue(a.id);
    expect(await hb.triggers.tick()).toBe(1);
    const runA = hb.triggers.get(a.id)!.last_run_id!;
    for (let i = 0; i < 200 && startedPayload(hb.eventStore, runA).continuedFrom === undefined && hb.runStore.get(runA)!.status !== 'running'; i++) await sleep(25);
    expect(hb.engine.hasActiveRunInSession('sess_busy')).toBe(true); // 前提：A 的任务确实在跑
    expect(hb.engine.hasActiveRunInSession('sess_quiet')).toBe(false);
    expect(hb.engine.hasActiveRunInSession('')).toBe(false);

    hb.makeDue(b.id);
    hb.makeDue(c.id);
    expect(await hb.triggers.tick()).toBe(1); // 只发射了 C

    expect(hb.triggers.get(b.id)!.last_run_id ?? null).toBeNull();
    const [skipped] = hb.triggers.listExecutions(b.id);
    expect(skipped).toMatchObject({ status: 'skipped', runId: null });
    expect(skipped.detail).toContain('sess_busy');
    expect(hb.triggers.listExecutions(c.id)[0]?.status).toBe('started'); // 别的会话不受牵连

    release();
    expect(await waitStatus(hb.runStore, runA, ['completed'])).toBe('completed');
    expect(hb.engine.hasActiveRunInSession('sess_busy')).toBe(false);

    hb.makeDue(b.id);
    expect(await hb.triggers.tick()).toBe(1); // 会话空出来了 → B 照常发射
    const runB = hb.triggers.get(b.id)!.last_run_id!;
    expect(runB).toBeTruthy();
    expect(await waitStatus(hb.runStore, runB, ['completed'])).toBe('completed'); // 跑完再收摊（别让它在关库之后还在跑）
  });
});
