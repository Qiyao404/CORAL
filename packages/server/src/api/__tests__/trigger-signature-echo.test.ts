import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createHmac } from 'crypto';

/**
 * B13 · web 钩子的两道护栏（2026-12-30）
 *
 *  · 可选验签：设了密钥的钩子，请求必须带 x-coral-signature: sha256=<HMAC-SHA256(密钥, 原始正文)>；
 *    不带 / 不对 → 401，不开任务。没设密钥的钩子照旧"谁知道地址谁能触发"（创建响应里带一句提醒）。
 *  · 回声抑制：开了窗口的钩子，窗口内送来与上一轮完全相同的内容 → 判为回声（自己触发的动作绕了一圈回来），
 *    跳过并留痕，不再开一轮同样的任务。默认关（老行为不变：上一轮结束后同样的内容再来照常触发），按钩子自愿开启；0 = 不抑制。
 *    运行时自己直接打自己的接口那一层，早已由"带自我标记的写请求一律拒"挡住，这里不重复。
 */

const tmp = mkdtempSync(join(tmpdir(), 'coral-hook-guard-'));
process.env.DATABASE_PATH = join(tmp, 'hook-guard.db');

const Fastify = (await import('fastify')).default;
const { TriggerService } = await import('../../services/trigger-service.js');
const { registerTriggerRoutes } = await import('../../api/trigger.routes.js');
const { closeDb } = await import('../../store/index.js');

let app: ReturnType<typeof Fastify>;
const svc = new TriggerService();
let n = 0;
svc.bind({
  startRun: async () => ({ runId: `tr_${++n}` }),
  isRunActive: () => false,
  cancelRun: () => {},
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

const post = (url: string, payload: unknown, headers: Record<string, string> = {}) =>
  app.inject({ method: 'POST', url, headers: { 'content-type': 'application/json', ...headers }, payload: JSON.stringify(payload) });
const patch = (url: string, payload: unknown) =>
  app.inject({ method: 'PATCH', url, headers: { 'content-type': 'application/json' }, payload: payload as any });
const sign = (secret: string, raw: string) => `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`;
const createHook = async (extra: Record<string, unknown> = {}) =>
  (await post('/api/triggers', { name: `钩子 ${Math.random()}`, kind: 'webhook', action: { goal: '处理 {{text}}' }, ...extra })).json().schedule as { id: string; hasSecret: boolean };

describe('可选验签', () => {
  it('设了密钥的钩子：不带签名 / 签名错 → 401 + HOOK_SIGNATURE_INVALID，不开任务；签名对 → 200；密钥不出现在任何响应里', async () => {
    const secret = 's3cret-密钥-0001';
    const created = await post('/api/triggers', { name: '带密钥', kind: 'webhook', action: { goal: '处理 {{text}}' }, secret });
    expect(created.statusCode).toBe(201);
    expect(created.json().schedule.hasSecret).toBe(true);
    expect(created.body).not.toContain(secret);
    const hook = `/api/hooks/${created.json().schedule.id}`;
    const raw = JSON.stringify({ text: 'hello' });
    const before = n;

    const missing = await post(hook, { text: 'hello' });
    expect(missing.statusCode).toBe(401);
    expect(missing.json().code).toBe('HOOK_SIGNATURE_INVALID');
    const wrong = await post(hook, { text: 'hello' }, { 'x-coral-signature': sign('not-the-secret', raw) });
    expect(wrong.statusCode).toBe(401);
    expect(n).toBe(before); // 一次任务都没开

    const ok = await post(hook, { text: 'hello' }, { 'x-coral-signature': sign(secret, raw) });
    expect(ok.statusCode).toBe(200);
    expect(n).toBe(before + 1);

    const list = await app.inject('/api/triggers');
    expect(list.statusCode).toBe(200);
    expect(list.body).not.toContain(secret);
    const one = (await app.inject(`/api/triggers/${created.json().schedule.id}/executions`)).body;
    expect(one).not.toContain(secret);
  });

  it('没设密钥的钩子：照旧能触发；创建响应里带一句提醒；密钥太短 → 400', async () => {
    const created = await post('/api/triggers', { name: '无密钥', kind: 'webhook', action: { goal: '处理 {{text}}' } });
    expect(created.statusCode).toBe(201);
    expect(created.json().schedule.hasSecret).toBe(false);
    expect(String(created.json().warning)).toContain('密钥');
    expect((await post(`/api/hooks/${created.json().schedule.id}`, { text: 'x' })).statusCode).toBe(200);
    expect((await post('/api/triggers', { name: '短密钥', kind: 'webhook', action: { goal: 'x' }, secret: 'short' })).statusCode).toBe(400);
  });

  it('修改：可以补设 / 清掉密钥', async () => {
    const hook = await createHook();
    const url = `/api/hooks/${hook.id}`;
    expect((await post(url, { text: 'a' })).statusCode).toBe(200);
    const set = await patch(`/api/triggers/${hook.id}`, { secret: 'later-secret-0002' });
    expect(set.statusCode).toBe(200);
    expect(set.json().schedule.hasSecret).toBe(true);
    expect(set.body).not.toContain('later-secret-0002');
    expect((await post(url, { text: 'a' })).statusCode).toBe(401);
    const cleared = await patch(`/api/triggers/${hook.id}`, { secret: null });
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json().schedule.hasSecret).toBe(false);
    expect((await post(url, { text: 'b' })).statusCode).toBe(200);
    expect((await patch(`/api/triggers/${hook.id}`, { secret: 'short' })).statusCode).toBe(400);
  });
});

describe('回声抑制', () => {
  it('窗口内同一钩子送来与上一轮完全相同的内容 → 409 + TRIGGER_ECHO_SUPPRESSED，不开任务，留一条跳过记录；内容不同照常；窗口设 0 不抑制', async () => {
    const hook = await createHook({ echoWindowSec: 60 });
    const url = `/api/hooks/${hook.id}`;
    expect(hook.echo_window_sec).toBe(60);
    const before = n;
    expect((await post(url, { text: 'same' })).statusCode).toBe(200);
    const echo = await post(url, { text: 'same' });
    expect(echo.statusCode).toBe(409);
    expect(echo.json().code).toBe('TRIGGER_ECHO_SUPPRESSED');
    expect(n).toBe(before + 1);
    expect((await post(url, { text: 'different' })).statusCode).toBe(200);
    expect(n).toBe(before + 2);
    const execs = (await app.inject(`/api/triggers/${hook.id}/executions`)).json().items as Array<{ status: string; detail: string | null }>;
    const skipped = execs.filter(e => e.status === 'skipped');
    expect(skipped).toHaveLength(1);
    expect(String(skipped[0].detail)).toContain('回声');

    const off = await createHook({ echoWindowSec: 0 });
    const b2 = n;
    expect((await post(`/api/hooks/${off.id}`, { text: 'same' })).statusCode).toBe(200);
    expect((await post(`/api/hooks/${off.id}`, { text: 'same' })).statusCode).toBe(200);
    expect(n).toBe(b2 + 2);
  });

  it('不设窗口（默认）：同样的内容紧接着再来照常触发——老行为不变，回声抑制要按钩子自愿开启', async () => {
    const hook = await createHook();
    const before = n;
    expect((await post(`/api/hooks/${hook.id}`, { text: 'again' })).statusCode).toBe(200);
    expect((await post(`/api/hooks/${hook.id}`, { text: 'again' })).statusCode).toBe(200);
    expect(n).toBe(before + 2);
  });

  it('过了窗口就不再是回声；窗口按钩子设；可以改', async () => {
    let now = 1_700_000_000_000;
    const clocked = new TriggerService({ now: () => now });
    clocked.bind({ startRun: async () => ({ runId: `tr_${++n}` }), isRunActive: () => false, cancelRun: () => {} });
    try {
      const created = clocked.create({ name: '带时钟', kind: 'webhook', spec: '', action: { goal: '处理 {{text}}' }, echoWindowSec: 30 });
      expect(created.ok).toBe(true);
      const row = created.schedule!;
      const before = n;
      expect((await clocked.fireWebhook(row.id, { text: 'tick' })).ok).toBe(true);
      expect((await clocked.fireWebhook(row.id, { text: 'tick' })).code).toBe('TRIGGER_ECHO_SUPPRESSED');
      now += 31_000;
      expect((await clocked.fireWebhook(row.id, { text: 'tick' })).ok).toBe(true);
      expect(n).toBe(before + 2);
      expect(clocked.create({ name: '默认不抑制', kind: 'webhook', spec: '', action: { goal: 'x' } }).schedule!.echo_window_sec).toBe(0);
    } finally {
      clocked.stopLoop();
    }
    const hook = await createHook();
    expect(hook.echo_window_sec).toBe(0);
    expect((await patch(`/api/triggers/${hook.id}`, { echoWindowSec: 5 })).json().schedule.echo_window_sec).toBe(5);
    const bad = await patch(`/api/triggers/${hook.id}`, { echoWindowSec: -1 });
    expect(bad.statusCode).toBe(400);
    expect((await patch(`/api/triggers/${hook.id}`, {})).statusCode).toBe(400);
  });
});
