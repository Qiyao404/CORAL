import { describe, it, expect, vi, afterEach } from 'vitest';
import { api } from '../client';

afterEach(() => vi.unstubAllGlobals());

type Call = { url: string; init: any };
function stubApi() {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: any) => {
    calls.push({ url, init });
    return new Response(JSON.stringify({ success: true }), { status: 200, headers: { 'content-type': 'application/json' } });
  }));
  return calls;
}

describe('api：触发器护栏相关的三个方法', () => {
  it('改单轮时限：PATCH，传数字；null 表示不限', async () => {
    const calls = stubApi();
    await api.setTriggerLimit('sch_1', 45);
    await api.setTriggerLimit('sch_1', null);
    expect(calls.map(c => c.url)).toEqual(['/api/triggers/sch_1', '/api/triggers/sch_1']);
    expect(calls.every(c => c.init.method === 'PATCH')).toBe(true);
    expect(JSON.parse(calls[0].init.body)).toEqual({ maxDurationMin: 45 });
    expect(JSON.parse(calls[1].init.body)).toEqual({ maxDurationMin: null });
  });

  it('逐次执行记录：GET，带条数', async () => {
    const calls = stubApi();
    await api.listTriggerExecutions('sch_1', 5);
    expect(calls[0].url).toBe('/api/triggers/sch_1/executions?limit=5');
    expect(calls[0].init.method ?? 'GET').toBe('GET');
  });
});
