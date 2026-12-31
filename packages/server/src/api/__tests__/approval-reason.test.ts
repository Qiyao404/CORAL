import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

/**
 * 审批接口的"拒绝并说明"（2026-12-18）：拒绝时可以带一句说明，原样交给运行引擎（再由它回给模型）。
 * 不带说明时请求的处理与原来一样；说明去首尾空白、留空当作没写、过长截到 500 字。
 */

const tmp = mkdtempSync(join(tmpdir(), 'coral-approval-reason-'));
process.env.DATABASE_PATH = join(tmp, 'approval-reason.db');

const Fastify = (await import('fastify')).default;
const { registerRunRoutes } = await import('../run.routes.js');
const { closeDb } = await import('../../store/index.js');

let app: ReturnType<typeof Fastify>;
const engine: any = { store: { get: () => ({ id: 'r1', mode: 'free' }) }, resolveApproval: vi.fn(() => true) };
const graphSvc: any = { resolveApproval: vi.fn(() => true) };

beforeAll(async () => {
  app = Fastify({ logger: false });
  registerRunRoutes(app, engine, graphSvc);
  await app.ready();
});
afterAll(async () => {
  await app.close();
  closeDb();
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
});

const post = (payload: Record<string, unknown>) => app.inject({
  method: 'POST', url: '/api/runs/r1/approvals/a1', headers: { 'content-type': 'application/json' }, payload: payload as any,
});

describe('审批接口：拒绝并说明', () => {
  it('无效的确认值不能变成同意，原文件变更时返回冲突', async () => {
    engine.resolveApproval.mockClear();
    for (const approved of ['false', 1, null]) expect((await post({ approved })).statusCode).toBe(400);
    expect(engine.resolveApproval).not.toHaveBeenCalled();
    engine.resolveApproval.mockReturnValueOnce('stale');
    const res = await post({ approved: true });
    expect(engine.resolveApproval).toHaveBeenCalledWith('r1', 'a1', true, 'once', undefined);
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toContain('重新审核');
  });

  it('带说明拒绝 → 说明原样交给运行引擎（去首尾空白）', async () => {
    engine.resolveApproval.mockClear();
    const res = await post({ approved: false, reason: '  别动这个文件，换个名字  ' });
    expect(res.statusCode).toBe(200);
    expect(engine.resolveApproval).toHaveBeenCalledTimes(1);
    expect(engine.resolveApproval).toHaveBeenCalledWith('r1', 'a1', false, 'once', '别动这个文件，换个名字');
  });

  it('不带说明 / 说明是空白 → 交出去的说明是 undefined（引擎那边的文案与原来一样）', async () => {
    engine.resolveApproval.mockClear();
    expect((await post({ approved: false })).statusCode).toBe(200);
    expect((await post({ approved: false, reason: '   ' })).statusCode).toBe(200);
    expect((await post({ approved: true, scope: 'session' })).statusCode).toBe(200);
    expect(engine.resolveApproval.mock.calls.map(c => [c[2], c[3], c[4]])).toEqual([
      [false, 'once', undefined], [false, 'once', undefined], [true, 'session', undefined],
    ]);
  });

  it('说明太长 → 截到 500 字，不报错（用户要的是"拒绝"这个动作先成立）', async () => {
    engine.resolveApproval.mockClear();
    const res = await post({ approved: false, reason: '长'.repeat(2000) });
    expect(res.statusCode).toBe(200);
    expect(engine.resolveApproval.mock.calls[0][4]).toHaveLength(500);
  });

  it('说明不是文字（数字 / 对象）→ 当作没写', async () => {
    engine.resolveApproval.mockClear();
    await post({ approved: false, reason: 12345 });
    await post({ approved: false, reason: { text: 'x' } });
    expect(engine.resolveApproval.mock.calls.map(c => c[4])).toEqual([undefined, undefined]);
  });

  it('图模式：说明同样交给图运行服务', async () => {
    graphSvc.resolveApproval.mockClear();
    engine.store.get = () => ({ id: 'r1', mode: 'graph' });
    try {
      expect((await post({ approved: false, reason: '这一步不要跑' })).statusCode).toBe(200);
      expect(graphSvc.resolveApproval).toHaveBeenCalledWith('r1', 'a1', false, undefined, '这一步不要跑');
    } finally {
      engine.store.get = () => ({ id: 'r1', mode: 'free' });
    }
  });
});
