import { describe, it, expect } from 'vitest';

/**
 * 退役的接口（B10，2026-12-30）：删掉的接口不要一删了之——老脚本 / 老客户端还会来调。
 * 退役 = 路径照旧占着，打过来一律 410，并带上"由什么取代、下一步怎么做"。
 * 仓库历史上还没删过接口，所以正式清单是空的；这里用一条假的退役接口验证机制本身。
 */

const Fastify = (await import('fastify')).default;
const { registerRetiredRoutes, assertRetiredRoutesConsistent, ROUTE_REGISTRY, RETIRED_ROUTES, ROUTE_RETIRED_CODE } = await import('../route-registry.js');

const FAKE_KEY = 'POST /api/runs/:runId/pause';
const FAKE_INFO = {
  replacedBy: 'POST /api/runs/:runId/input（mode=interrupt）',
  nextStep: '要"先停一下、换个说法"：发 input 并带 mode=interrupt，当前这一步作废、任务不结束',
};

describe('退役接口', () => {
  it('打退役接口 → 410 + 专门的码 + 由什么取代 + 下一步；路径参数照常匹配；别的路径仍是 404', async () => {
    const app = Fastify({ logger: false });
    registerRetiredRoutes(app, { [FAKE_KEY]: FAKE_INFO });
    await app.ready();
    try {
      const res = await app.inject({ method: 'POST', url: '/api/runs/r_abc/pause', headers: { 'content-type': 'application/json' }, payload: {} });
      expect(res.statusCode).toBe(410);
      const body = res.json();
      expect(body.code).toBe(ROUTE_RETIRED_CODE);
      expect(body.route).toBe(FAKE_KEY);
      expect(body.replacedBy).toBe(FAKE_INFO.replacedBy);
      expect(body.nextStep).toBe(FAKE_INFO.nextStep);
      expect(String(body.error)).toContain('退役');
      expect((await app.inject({ method: 'POST', url: '/api/runs/r_abc/nothing-here', payload: {} })).statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });

  it('退役清单与登记表对不上 → 抛错（启动失败好过悄悄 404）', () => {
    expect(() => assertRetiredRoutesConsistent({ [FAKE_KEY]: FAKE_INFO }, { [FAKE_KEY]: 'write' })).toThrow(/不是 'retired'/);
    expect(() => assertRetiredRoutesConsistent({}, { [FAKE_KEY]: 'retired' })).toThrow(/退役清单里没有/);
    expect(() => assertRetiredRoutesConsistent({ [FAKE_KEY]: FAKE_INFO }, { [FAKE_KEY]: 'retired' })).not.toThrow();
  });

  it('正式清单与登记表一致（现在是空的：仓库历史上还没删过接口）', () => {
    expect(() => assertRetiredRoutesConsistent()).not.toThrow();
    expect(Object.keys(RETIRED_ROUTES)).toHaveLength(0);
    expect(Object.values(ROUTE_REGISTRY).filter(c => c === 'retired')).toHaveLength(0);
  });
});
