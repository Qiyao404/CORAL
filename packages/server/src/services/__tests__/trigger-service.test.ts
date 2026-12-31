import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const tmp = mkdtempSync(join(tmpdir(), 'coral-trig-'));
process.env.DATABASE_PATH = join(tmp, 'trig.db');

const { TriggerService, nextCronTime } = await import('../trigger-service.js');
const { closeDb, getDb } = await import('../../store/db.js');

let svc: TriggerService;
const fired: Array<{ action: any; vars: any }> = [];

beforeAll(() => {
  svc = new TriggerService();
  svc.bind({
    startRun: async (action, vars) => {
      fired.push({ action, vars });
      return { runId: `r_fake_${fired.length}` };
    },
  });
});
afterAll(() => {
  closeDb();
  rmSync(tmp, { recursive: true, force: true });
});

describe('nextCronTime — cron 子集解析', () => {
  it('基本字段/步进/区间/列表', () => {
    const base = new Date('2026-10-04T10:00:00Z'); // 周日
    expect(nextCronTime('* * * * *', base)).toBeTruthy();
    expect(nextCronTime('*/15 * * * *', base)?.getUTCMinutes()).toBe(15);
    expect(nextCronTime('0 9 * * 1', base)?.getUTCDay()).toBe(1); // 下周一
    expect(nextCronTime('30 8 1-10 * *', base)?.getUTCDate()).toBeLessThanOrEqual(10);
    expect(nextCronTime('0 9,18 * * *', base)).toBeTruthy();
  });
  it('REG-14 回归：0 9 * * 1（每周一）在周二/周三不得命中（OR 语义误判曾致每天触发）', () => {
    const base = new Date('2026-10-06T10:00:00Z'); // 周二
    for (let i = 0; i < 7 * 24 * 60; i++) {
      const t = new Date(base.getTime() + i * 60000);
      const next = nextCronTime('0 9 * * 1', t);
      // 从周二开始的 7 天内的"下一次"必须是下周一，绝不能是周二~周日
      const day = next ? next.getUTCDay() : -1;
      expect([0, 1]).toContain(day); // 只有周一(1)或已在周一后算下周一(0 不可能——周日不在集合)
      if (day === 1) break;
    }
  });

  it('非法表达式返回 null', () => {
    expect(nextCronTime('* * * *')).toBeNull();
    expect(nextCronTime('61 * * * *')).toBeNull();
    expect(nextCronTime('a * * * *')).toBeNull();
  });
});

describe('TriggerService — 定时与 webhook（M3-5）', () => {
  it('创建校验：interval <60s 拒绝；cron 非法拒绝；goal 必填', () => {
    expect(svc.create({ name: 'x', kind: 'interval', spec: '30', action: { mode: 'free', goal: 'g' } }).ok).toBe(false);
    expect(svc.create({ name: 'x', kind: 'cron', spec: 'bad', action: { mode: 'free', goal: 'g' } }).ok).toBe(false);
    expect(svc.create({ name: 'x', kind: 'interval', spec: '300', action: { mode: 'free', goal: '' } }).ok).toBe(false);
  });

  it('tick：due 的 interval 触发 fire（创建 run）并推进 next_fire_at；未 due 的不动', async () => {
    const due = svc.create({ name: 'due', kind: 'interval', spec: '60', action: { mode: 'free', goal: '每分钟任务' } });
    const notDue = svc.create({ name: 'notdue', kind: 'interval', spec: '3600', action: { mode: 'free', goal: '每小时' } });
    expect(due.ok && notDue.ok).toBe(true);
    // 创建即 +60s 不算 due — 手动把 due 的下次触发拨到过去
    const { getDb } = await import('../../store/db.js');
    getDb().prepare(`UPDATE schedules SET next_fire_at = ? WHERE id = ?`).run('2000-01-01T00:00:00.000Z', due.schedule!.id);

    const n = await svc.tick();
    expect(n).toBe(1);
    expect(fired).toHaveLength(1);
    expect(fired[0].action.goal).toBe('每分钟任务');

    const dueRow = svc.get(due.schedule!.id)!;
    expect(dueRow.fire_count).toBe(1);
    expect(new Date(dueRow.next_fire_at!).getTime()).toBeGreaterThan(Date.now());
    const notDueRow = svc.get(notDue.schedule!.id)!;
    expect(notDueRow.fire_count).toBe(0);
  });

  it('定时复用每次都发到新的可访问对话，不续接上次材料或权限', async () => {
    const created = svc.create({ name: '日历', kind: 'cron', spec: '0 8 * * *', action: { mode: 'free', goal: '日报', freshSession: true } });
    expect(created.ok).toBe(true);
    const id = created.schedule!.id;
    const { getDb } = await import('../../store/db.js');
    const ids = new Set<string>();
    for (let i = 0; i < 2; i++) {
      getDb().prepare('UPDATE schedules SET next_fire_at = ? WHERE id = ?').run('2000-01-01T00:00:00.000Z', id);
      expect(await svc.tick()).toBe(1);
      const { action } = fired.at(-1)!;
      expect(action.goal).toBe('日报');
      expect(action.workspaceId).toBeUndefined();
      expect(action.sessionId).toMatch(/^sess_/);
      ids.add(action.sessionId);
    }
    expect(ids.size).toBe(2);
    expect(svc.get(id)?.fire_count).toBe(2);
    svc.remove(id);
  });

  it('启停：disable 后 tick 不再触发', async () => {
    const r = svc.create({ name: 'stop', kind: 'interval', spec: '60', action: { mode: 'free', goal: 'x' } });
    const { getDb } = await import('../../store/db.js');
    getDb().prepare(`UPDATE schedules SET next_fire_at = ? WHERE id = ?`).run('2000-01-01T00:00:00.000Z', r.schedule!.id);
    const before = fired.length;
    svc.setEnabled(r.schedule!.id, false);
    await svc.tick();
    expect(fired.length).toBe(before);
  });

  it('webhook：POST 触发 + body 变量注入 goal 模板 {{key}}', async () => {
    const r = svc.create({
      name: 'hook',
      kind: 'webhook',
      spec: '',
      action: { mode: 'free', goal: '处理告警：{{title}}（级别 {{level}}）' },
    });
    expect(r.ok).toBe(true);
    const hookId = r.schedule!.id;
    expect(hookId.startsWith('hook_')).toBe(true);

    const res = await svc.fireWebhook(hookId, { title: 'CPU 过高', level: 'P1' });
    expect(res.ok).toBe(true);
    const last = fired[fired.length - 1];
    expect(last.action.goal).toBe('处理告警：CPU 过高（级别 P1）');
    expect(svc.get(hookId)!.fire_count).toBe(1);

    // 不存在的 hook 404 语义
    expect((await svc.fireWebhook('hook_nonexistent', {})).ok).toBe(false);
  });

  it('fire 失败记 last_error（startRun 抛错）', async () => {
    const errSvc = new TriggerService();
    errSvc.bind({
      startRun: async () => { throw new Error('引擎炸了'); },
    });
    const r = errSvc.create({ name: 'bad', kind: 'interval', spec: '60', action: { mode: 'free', goal: 'x' } });
    const { getDb } = await import('../../store/db.js');
    getDb().prepare(`UPDATE schedules SET next_fire_at = ? WHERE id = ?`).run('2000-01-01T00:00:00.000Z', r.schedule!.id);
    await errSvc.tick();
    expect(errSvc.get(r.schedule!.id)!.last_error).toContain('引擎炸了');
  });
});

describe('触发器三条护栏：防重叠 / 逐次执行记录 / 单轮时限（2026-12-18）', () => {
  let guards: TriggerService;
  /** "还在跑"的 run；startRun 会放进去，测试里手动拿出来表示"跑完了" */
  const active = new Set<string>();
  const started: string[] = [];
  const cancelled: Array<{ runId: string; reason: string }> = [];
  const forceDue = (id: string) => getDb().prepare(`UPDATE schedules SET next_fire_at = ? WHERE id = ?`).run('2000-01-01T00:00:00.000Z', id);

  beforeAll(() => {
    guards = new TriggerService();
    guards.bind({
      startRun: async () => {
        const runId = `g_${started.length + 1}`;
        started.push(runId);
        active.add(runId);
        return { runId };
      },
      isRunActive: runId => active.has(runId),
      cancelRun: (runId, reason) => {
        cancelled.push({ runId, reason });
        return active.delete(runId);
      },
    });
  });
  afterEach(() => vi.useRealTimers());

  it('上一轮还在跑 → 到期也不发射，记一条"因重叠跳过"（不计入触发次数，下次时间照常推进）；上一轮结束后照常发射', async () => {
    const r = guards.create({ name: 'overlap', kind: 'interval', spec: '60', action: { mode: 'free', goal: '巡检' } });
    const id = r.schedule!.id;
    forceDue(id);
    expect(await guards.tick()).toBe(1);
    const firstRun = started[started.length - 1];
    expect(guards.get(id)!.last_run_id).toBe(firstRun); // 前提：记下了这一轮的 run

    forceDue(id);
    const startedBefore = started.length;
    expect(await guards.tick()).toBe(0); // 上一轮（firstRun）还在 active 里
    expect(started).toHaveLength(startedBefore);
    expect(guards.listExecutions(id).map(e => e.status)).toEqual(['skipped', 'started']); // 新的在前
    expect(guards.listExecutions(id)[0].detail).toContain('还在运行');
    expect(guards.listExecutions(id)[0].runId).toBe(firstRun);
    expect(guards.get(id)!.fire_count).toBe(1);
    // 跳过的这一次照常推进下次时间：否则会停在过去、每一拍都再来试
    expect(Date.parse(guards.get(id)!.next_fire_at!)).toBeGreaterThan(Date.now());

    active.delete(firstRun); // 上一轮跑完了
    forceDue(id);
    expect(await guards.tick()).toBe(1);
    expect(guards.get(id)!.last_run_id).not.toBe(firstRun);
    expect(guards.listExecutions(id).map(e => e.status)).toEqual(['started', 'skipped', 'started']);
    expect(guards.get(id)!.fire_count).toBe(2);
  });

  it('webhook 同样防重叠：上一轮没结束时再来请求 → 不开新 run，回"跳过"的原因', async () => {
    const r = guards.create({ name: 'hook-overlap', kind: 'webhook', spec: '', action: { mode: 'free', goal: '处理' } });
    const id = r.schedule!.id;
    const a = await guards.fireWebhook(id, {});
    expect(a.ok).toBe(true);
    const b = await guards.fireWebhook(id, {});
    expect(b.ok).toBe(false);
    expect(b.message).toContain('还在运行');
    expect(guards.listExecutions(id).map(e => e.status)).toEqual(['skipped', 'started']);
  });

  it('没接"还在跑"的判断（老的接线方式）→ 不做重叠检查，行为与原来一样', async () => {
    const legacy = new TriggerService();
    let n = 0;
    legacy.bind({ startRun: async () => ({ runId: `legacy_${++n}` }) });
    const r = legacy.create({ name: 'legacy', kind: 'webhook', spec: '', action: { mode: 'free', goal: 'x' } });
    expect((await legacy.fireWebhook(r.schedule!.id, {})).ok).toBe(true);
    expect((await legacy.fireWebhook(r.schedule!.id, {})).ok).toBe(true);
    expect(n).toBe(2);
    expect(legacy.listExecutions(r.schedule!.id).map(e => e.status)).toEqual(['started', 'started']);
  });

  it('逐次执行记录：发射成功 / 失败各记一条，带时间与原因', async () => {
    const failing = new TriggerService();
    failing.bind({ startRun: async () => { throw new Error('图校验失败: 缺少节点'); } });
    const r = failing.create({ name: 'fail-record', kind: 'webhook', spec: '', action: { mode: 'free', goal: 'x' } });
    const res = await failing.fireWebhook(r.schedule!.id, {});
    expect(res.ok).toBe(false); // 前提：这次确实失败了
    const execs = failing.listExecutions(r.schedule!.id);
    expect(execs).toHaveLength(1);
    expect(execs[0]).toMatchObject({ status: 'failed', runId: null });
    expect(execs[0].detail).toContain('图校验失败');
    expect(Date.parse(execs[0].firedAt)).not.toBeNaN();
  });

  it('每个触发器只留最近 200 条记录（裁的是存储，不只是查询条数）', async () => {
    const r = guards.create({ name: 'long-history', kind: 'webhook', spec: '', action: { mode: 'free', goal: 'x' } });
    const id = r.schedule!.id;
    const runIds: string[] = [];
    for (let i = 0; i < 205; i++) {
      const res = await guards.fireWebhook(id, {});
      expect(res.ok, `第 ${i + 1} 次`).toBe(true); // 每一次都真的发射了（上一轮立刻结束，不会被防重叠跳过）
      runIds.push(res.runId!);
      active.delete(res.runId!);
    }
    expect(new Set(runIds).size).toBe(205); // 前提：205 轮各不相同
    const stored = getDb().prepare('SELECT COUNT(*) AS n FROM trigger_executions WHERE schedule_id = ?').get(id) as { n: number };
    expect(stored.n).toBe(200);
    const kept = getDb().prepare('SELECT run_id FROM trigger_executions WHERE schedule_id = ?').all(id).map((row: any) => row.run_id);
    expect(kept.sort()).toEqual(runIds.slice(5).sort()); // 留下的是最近的 200 条（最早 5 条被裁掉）
    expect(guards.listExecutions(id, 500)).toHaveLength(200);
    expect(guards.listExecutions(id, 500)[0].runId).toBe(runIds[204]);
  });

  it('单轮时限：到点还在跑 → 取消并标明原因，记录标为超时；到点前已结束 → 什么都不做', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-01T00:00:00Z'));
    const r = guards.create({ name: 'deadline', kind: 'webhook', spec: '', action: { mode: 'free', goal: '长任务' }, maxDurationMin: 5 });
    const id = r.schedule!.id;
    const slow = await guards.fireWebhook(id, {});
    expect(slow.ok).toBe(true);
    const slowRun = slow.runId!;
    expect(cancelled.filter(c => c.runId === slowRun)).toHaveLength(0); // 前提：还没被取消

    await vi.advanceTimersByTimeAsync(4 * 60_000);
    expect(cancelled.filter(c => c.runId === slowRun)).toHaveLength(0); // 差一分钟：不动
    await vi.advanceTimersByTimeAsync(60_000);
    expect(cancelled.find(c => c.runId === slowRun)?.reason).toBe('trigger_time_limit');
    expect(active.has(slowRun)).toBe(false);
    expect(guards.listExecutions(id)[0]).toMatchObject({ status: 'timed_out', runId: slowRun });
    expect(guards.listExecutions(id)[0].detail).toContain('5 分钟');
    expect(guards.listExecutions(id)[0].durationMs).toBe(5 * 60_000);

    // 到点前就跑完的那一轮：不会被取消，记录保持"已发射"
    const quick = await guards.fireWebhook(id, {});
    active.delete(quick.runId!);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(cancelled.find(c => c.runId === quick.runId)).toBeUndefined();
    expect(guards.listExecutions(id)[0]).toMatchObject({ status: 'started', runId: quick.runId });
  });

  it('没设时限的触发器：跑多久都不会被取消', async () => {
    vi.useFakeTimers();
    const r = guards.create({ name: 'no-deadline', kind: 'webhook', spec: '', action: { mode: 'free', goal: 'x' } });
    const res = await guards.fireWebhook(r.schedule!.id, {});
    expect(res.ok).toBe(true);
    const cancelledBefore = cancelled.length;
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
    expect(cancelled).toHaveLength(cancelledBefore);
    expect(active.has(res.runId!)).toBe(true);
  });

  it('单轮时限的取值：不填 / null = 不限；填了必须是 1–1440 的整数分钟；事后可以改', async () => {
    const none = guards.create({ name: 'no-limit', kind: 'webhook', spec: '', action: { mode: 'free', goal: 'x' } });
    expect(none.schedule!.max_duration_min).toBeNull();
    for (const bad of [0, -5, 1.5, 1441, NaN]) {
      expect(guards.create({ name: 'bad-limit', kind: 'webhook', spec: '', action: { mode: 'free', goal: 'x' }, maxDurationMin: bad }).ok, String(bad)).toBe(false);
    }
    const ok = guards.create({ name: 'limit', kind: 'webhook', spec: '', action: { mode: 'free', goal: 'x' }, maxDurationMin: 30 });
    expect(ok.schedule!.max_duration_min).toBe(30);
    expect(guards.setMaxDuration(ok.schedule!.id, 90).ok).toBe(true);
    expect(guards.get(ok.schedule!.id)!.max_duration_min).toBe(90);
    expect(guards.setMaxDuration(ok.schedule!.id, null).ok).toBe(true);
    expect(guards.get(ok.schedule!.id)!.max_duration_min).toBeNull();
    expect(guards.setMaxDuration(ok.schedule!.id, 0).ok).toBe(false);
  });
});
