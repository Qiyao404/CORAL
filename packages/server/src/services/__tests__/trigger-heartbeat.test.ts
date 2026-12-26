import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

/**
 * 心跳触发（2026-12-25）：到点给同一个会话续推，而不是起一个新任务。
 * 触发器带 sessionId 时 fire 把它原样交给 startRun（续写哪个会话、怎么续接由接线和引擎决定）。
 * 续写同一个会话的任务不能并发——两个任务同时从同一段上下文往外写，对话线会搅在一起。
 * 原有的防重叠只看"这个触发器自己上一轮"；这里补上：同一个会话里已经有任务在跑（哪怕是别的触发器发起的）→ 跳过这一次。
 */

const tmp = mkdtempSync(join(tmpdir(), 'coral-hb-'));
process.env.DATABASE_PATH = join(tmp, 'hb.db');

const { TriggerService } = await import('../trigger-service.js');
const { closeDb, getDb } = await import('../../store/db.js');

type Sent = { action: Record<string, unknown>; vars: Record<string, unknown> };
let svc: TriggerService;
let sent: Sent[];
/** 接线里"会话是否忙"的判断：这里用替身，指向 busy 这个会话 */
let busy: string | null;
let askedSessions: string[];

function wire(withSessionCheck: boolean) {
  svc = new TriggerService();
  svc.bind({
    startRun: async (action, vars) => { sent.push({ action: { ...action }, vars }); return { runId: `r_${sent.length}` }; },
    ...(withSessionCheck ? { isSessionActive: (sid: string) => { askedSessions.push(sid); return sid === busy; } } : {}),
  });
}
const makeDue = (id: string) => getDb().prepare(`UPDATE schedules SET next_fire_at = ? WHERE id = ?`).run('2000-01-01T00:00:00.000Z', id);
const nextFireOf = (id: string) => (getDb().prepare(`SELECT next_fire_at, fire_count FROM schedules WHERE id = ?`).get(id) as any);

beforeAll(() => { wire(true); });
beforeEach(() => {
  sent = []; busy = null; askedSessions = [];
  getDb().prepare(`DELETE FROM schedules`).run();
  getDb().prepare(`DELETE FROM trigger_executions`).run();
});
afterAll(() => { closeDb(); rmSync(tmp, { recursive: true, force: true }); });

describe('带 sessionId 的触发器：会话原样交给 startRun', () => {
  it('带 sessionId → action 里有它；不带 → action 里没有这个键（每次开新对话）', async () => {
    const hb = svc.create({ name: '心跳', kind: 'interval', spec: '60', action: { mode: 'free', goal: '接着上回', sessionId: 'sess_a' } }).schedule!;
    const fresh = svc.create({ name: '普通', kind: 'interval', spec: '60', action: { mode: 'free', goal: '新任务' } }).schedule!;
    makeDue(hb.id); makeDue(fresh.id);

    await svc.tick();

    expect(sent).toHaveLength(2); // 前提：两个都发射了
    const byGoal = Object.fromEntries(sent.map(s => [s.action.goal, s.action]));
    expect(byGoal['接着上回'].sessionId).toBe('sess_a');
    expect(byGoal['新任务']).not.toHaveProperty('sessionId');
  });
});

describe('同一个会话里已有任务在跑 → 跳过这一次', () => {
  it('别的触发器发起的任务还占着这个会话 → 不开新 run，记一条"因会话忙跳过"，下次时间照常推进，不计触发次数', async () => {
    const hb = svc.create({ name: '心跳 B', kind: 'interval', spec: '3600', action: { mode: 'free', goal: '跟进', sessionId: 'sess_busy' } }).schedule!;
    makeDue(hb.id);
    busy = 'sess_busy';

    const n = await svc.tick();

    expect(n).toBe(0);
    expect(sent).toHaveLength(0);
    expect(askedSessions).toEqual(['sess_busy']);
    const row = nextFireOf(hb.id);
    expect(row.fire_count).toBe(0);
    expect(new Date(row.next_fire_at).getTime()).toBeGreaterThan(Date.now()); // 推进到了下一次，不是停在过去
    const [log] = svc.listExecutions(hb.id);
    expect(log).toMatchObject({ status: 'skipped', runId: null });
    expect(log.detail).toContain('sess_busy');
    expect(log.detail).toContain('会话');
  });

  it('会话空出来后 → 照常发射', async () => {
    const hb = svc.create({ name: '心跳 B2', kind: 'interval', spec: '3600', action: { mode: 'free', goal: '跟进', sessionId: 'sess_free' } }).schedule!;
    makeDue(hb.id);
    busy = 'sess_free';
    await svc.tick();
    expect(sent).toHaveLength(0); // 前提：刚才确实被跳过了

    busy = null;
    makeDue(hb.id);
    const n = await svc.tick();

    expect(n).toBe(1);
    expect(sent).toHaveLength(1);
    expect(sent[0].action.sessionId).toBe('sess_free');
    expect(nextFireOf(hb.id).fire_count).toBe(1);
  });

  it('不带 sessionId 的触发器（每次开新对话）不受影响：不去问会话忙不忙', async () => {
    const plain = svc.create({ name: '普通', kind: 'interval', spec: '60', action: { mode: 'free', goal: '新任务' } }).schedule!;
    makeDue(plain.id);
    busy = 'anything';

    expect(await svc.tick()).toBe(1);

    expect(askedSessions).toEqual([]);
  });

  it('webhook 指向忙碌的会话 → 不开新 run，回"跳过"的原因', async () => {
    const hook = svc.create({ name: '钩子', kind: 'webhook', spec: '', action: { mode: 'free', goal: '汇报 {{x}}', sessionId: 'sess_busy' } }).schedule!;
    busy = 'sess_busy';

    const r = await svc.fireWebhook(hook.id, { x: 1 });

    expect(r.ok).toBe(false);
    expect(r.runId).toBeUndefined();
    expect(r.message).toContain('会话');
    expect(sent).toHaveLength(0);
  });

  it('没接"会话是否忙"的判断（老的接线方式）→ 不做这项检查，行为与原来一样', async () => {
    wire(false);
    try {
      const hb = svc.create({ name: '心跳 C', kind: 'interval', spec: '3600', action: { mode: 'free', goal: '跟进', sessionId: 'sess_busy' } }).schedule!;
      makeDue(hb.id);

      expect(await svc.tick()).toBe(1);

      expect(sent).toHaveLength(1);
      expect(sent[0].action.sessionId).toBe('sess_busy');
    } finally { wire(true); }
  });
});
