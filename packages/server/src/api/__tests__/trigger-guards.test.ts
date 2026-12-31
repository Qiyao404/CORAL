import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

/**
 * 触发器接口上的三条护栏（2026-12-18）：创建 / 修改时可带单轮时限；能查逐次执行记录；
 * webhook 在上一轮还没跑完时再来 → 409 + 专门的错误码（这次没触发，稍后再试）。
 */

const tmp = mkdtempSync(join(tmpdir(), 'coral-trigger-routes-'));
process.env.DATABASE_PATH = join(tmp, 'trigger-routes.db');

const Fastify = (await import('fastify')).default;
const { TriggerService } = await import('../../services/trigger-service.js');
const { registerTriggerRoutes } = await import('../trigger.routes.js');
const { closeDb } = await import('../../store/index.js');

let app: ReturnType<typeof Fastify>;
const svc = new TriggerService();
const active = new Set<string>();
let n = 0;
svc.bind({
  startRun: async () => { const runId = `tr_${++n}`; active.add(runId); return { runId }; },
  isRunActive: runId => active.has(runId),
  cancelRun: runId => active.delete(runId),
});

beforeAll(async () => {
  app = Fastify({ logger: false });
  registerTriggerRoutes(app, svc);
  await app.ready();
});
afterAll(async () => {
  await app.close();
  closeDb();
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
});

const json = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: unknown) =>
  app.inject({ method, url, headers: { 'content-type': 'application/json' }, payload: payload === undefined ? {} : (payload as any) });

describe('对话重复执行', () => {
  it('独立计划按服务端时区执行，编辑不复制授权，不复活停用项，非法修改不影响原计划', async () => {
    const base = { name: '每日摘要', kind: 'cron', spec: '15 8 * * *' };
    const action = { mode: 'free', goal: '整理摘要', freshSession: true };
    const zone = (await app.inject({ url: '/api/triggers' })).json();
    expect(zone.timeZone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
    for (const incompatible of [{ workspaceId: 'ws_x' }, { sessionId: 'sess_example' }]) {
      expect((await json('POST', '/api/triggers', { ...base, action: { ...action, ...incompatible } })).statusCode).toBe(400);
    }
    const res = await json('POST', '/api/triggers', { ...base, action });
    expect(res.statusCode).toBe(201);
    const { id, action_json } = res.json().schedule;
    expect(JSON.parse(action_json)).toEqual(action);
    const url = '/api/triggers/' + id;
    await json('PATCH', url, { enabled: false });
    const edit = { name: '每周摘要', spec: '15 8 * * 2', goal: '更新摘要' };
    for (const bad of [{ spec: 'bad' }, { goal: ' ' }, { enabled: true }]) {
      expect((await json('PATCH', url, { ...edit, ...bad })).statusCode).toBe(400);
      expect(svc.get(id)).toMatchObject({ enabled: 0, spec: base.spec, action_json });
    }
    const changed = await json('PATCH', url, edit);
    expect(changed.json().schedule).toMatchObject({ id, enabled: 0, next_fire_at: null, spec: edit.spec, name: edit.name });
    expect(JSON.parse(svc.get(id)!.action_json)).toEqual({ ...action, goal: edit.goal });
    const on = (await json('PATCH', url, { enabled: true })).json().schedule;
    expect(new Date(on.next_fire_at).getDay()).toBe(2);
    expect((await json('DELETE', url)).statusCode).toBe(200);
    expect(svc.get(id)).toBeNull();
  });
});

describe('触发器接口：单轮时限', () => {
  it('创建时可带 maxDurationMin；不合法的值 → 400', async () => {
    const ok = await json('POST', '/api/triggers', { name: '有时限', kind: 'webhook', action: { goal: 'x' }, maxDurationMin: 30 });
    expect(ok.statusCode).toBe(201);
    expect(ok.json().schedule.max_duration_min).toBe(30);
    for (const bad of [0, -1, 1441, 2.5]) {
      expect((await json('POST', '/api/triggers', { name: '坏时限', kind: 'webhook', action: { goal: 'x' }, maxDurationMin: bad })).statusCode).toBe(400);
    }
    expect((await json('POST', '/api/triggers', { name: '时限写成文字', kind: 'webhook', action: { goal: 'x' }, maxDurationMin: '半小时' })).statusCode).toBe(400);
    const none = await json('POST', '/api/triggers', { name: '不限', kind: 'webhook', action: { goal: 'x' } });
    expect(none.json().schedule.max_duration_min).toBeNull();
  });

  it('修改：可以改时限、也可以改启停；两样都不给 → 400；触发器不存在 → 404', async () => {
    const created = (await json('POST', '/api/triggers', { name: '待改', kind: 'webhook', action: { goal: 'x' }, maxDurationMin: 10 })).json().schedule as { id: string };
    const changed = await json('PATCH', `/api/triggers/${created.id}`, { maxDurationMin: 90 });
    expect(changed.statusCode).toBe(200);
    expect(changed.json().schedule.max_duration_min).toBe(90);
    const toggled = await json('PATCH', `/api/triggers/${created.id}`, { enabled: false });
    expect(toggled.statusCode).toBe(200);
    expect(toggled.json().schedule.enabled).toBe(0); // 老用法（只传 enabled）照常可用
    const cleared = await json('PATCH', `/api/triggers/${created.id}`, { enabled: true, maxDurationMin: null });
    expect(cleared.json().schedule.max_duration_min).toBeNull();
    expect((await json('PATCH', `/api/triggers/${created.id}`, {})).statusCode).toBe(400);
    expect((await json('PATCH', `/api/triggers/${created.id}`, { maxDurationMin: -5 })).statusCode).toBe(400);
    expect((await json('PATCH', `/api/triggers/${created.id}`, { enabled: 'yes' })).statusCode).toBe(400);
    expect((await json('PATCH', '/api/triggers/sch_nope', { enabled: false })).statusCode).toBe(404);
    expect((await json('PATCH', '/api/triggers/sch_nope', { maxDurationMin: 5 })).statusCode).toBe(404);
  });
});

describe('触发器接口：逐次执行记录与防重叠', () => {
  it('webhook：第一次触发 200 并带回 run；上一轮没结束时再来 → 409 + TRIGGER_OVERLAP_SKIPPED，不开新 run', async () => {
    const created = (await json('POST', '/api/triggers', { name: 'hook', kind: 'webhook', action: { goal: '处理 {{title}}' } })).json().schedule as { id: string };
    const first = await json('POST', `/api/hooks/${created.id}`, { title: '告警' });
    expect(first.statusCode).toBe(200);
    expect(first.json().runId).toBe('tr_1'); // 前提：确实开出了一轮
    const second = await json('POST', `/api/hooks/${created.id}`, { title: '又一条' });
    expect(second.statusCode).toBe(409);
    expect(second.json().code).toBe('TRIGGER_OVERLAP_SKIPPED');
    expect(second.json().error).toContain('还在运行');
    expect(n).toBe(1);
  });

  it('上一轮结束后恢复触发；执行记录按次可查（新的在前：发射 / 跳过 / 发射）', async () => {
    const created = (await json('POST', '/api/triggers', { name: 'hook2', kind: 'webhook', action: { goal: 'x' } })).json().schedule as { id: string };
    const a = await json('POST', `/api/hooks/${created.id}`, {});
    const runA = a.json().runId as string;
    await json('POST', `/api/hooks/${created.id}`, {});
    active.delete(runA);
    const c = await json('POST', `/api/hooks/${created.id}`, {});
    expect(c.statusCode).toBe(200);

    const list = await json('GET', `/api/triggers/${created.id}/executions`);
    expect(list.statusCode).toBe(200);
    expect(list.json().items.map((e: any) => e.status)).toEqual(['started', 'skipped', 'started']);
    expect(list.json().items[1].runId).toBe(runA);
    expect(list.json().items[1].detail).toContain('还在运行');
    const limited = await json('GET', `/api/triggers/${created.id}/executions?limit=1`);
    expect(limited.json().items).toHaveLength(1);
    expect((await json('GET', '/api/triggers/sch_nope/executions')).statusCode).toBe(404);
  });
});

describe('装配：服务启动时把两样判断接给了触发器', () => {
  it('index.ts 里触发器的绑定包含 isRunActive（防重叠）和 cancelRun（单轮时限）——少了任何一个，护栏在生产路径上就是空的', async () => {
    const { readFileSync } = await import('fs');
    const { fileURLToPath } = await import('url');
    const text = readFileSync(fileURLToPath(new URL('../../index.ts', import.meta.url)), 'utf8');
    const start = text.indexOf('triggerService.bind({');
    const end = text.indexOf('triggerService.startLoop()', start);
    expect(start).toBeGreaterThanOrEqual(0); // 前提：找到了绑定
    expect(end).toBeGreaterThan(start);
    const block = text.slice(start, end);
    expect(block).toContain('isRunActive:');
    expect(block).toContain('cancelRun:');
    expect(block).toContain("endReason: 'time_limit'");
    expect(block).toContain('eventReason: reason'); // 触发器给的原因标识原样写进取消事件
  });

  it('心跳（2026-12-25）：带 sessionId 的触发器续写既有会话（continueSession），不开新对话；会话里已有任务在跑就不并发', async () => {
    const { readFileSync } = await import('fs');
    const { fileURLToPath } = await import('url');
    const text = readFileSync(fileURLToPath(new URL('../../index.ts', import.meta.url)), 'utf8');
    const start = text.indexOf('triggerService.bind({');
    const end = text.indexOf('triggerService.startLoop()', start);
    expect(start).toBeGreaterThanOrEqual(0); // 前提：找到了绑定
    const block = text.slice(start, end);
    expect(block).toContain('continueSession: true');
    expect(block).toContain('isSessionActive:');
    expect(block).toContain('hasActiveRunInSession');
    // 无人值守：定时 / 触发的任务现场没有人，不反问、不等人点审批
    expect(block).toContain('unattended: true');
  });
});
