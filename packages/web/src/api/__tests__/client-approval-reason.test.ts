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
const bodyOf = (c: Call) => JSON.parse(c.init.body);

describe('api.resolveApproval：拒绝并说明', () => {
  it('带了理由 → 去首尾空白后放进请求体', async () => {
    const calls = stubApi();
    await api.resolveApproval('r1', 'a1', false, undefined, '  别动这个文件  ');
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('/api/runs/r1/approvals/a1');
    expect(calls[0].init.method).toBe('POST');
    expect(bodyOf(calls[0])).toEqual({ approved: false, reason: '别动这个文件' });
  });

  it('没带理由 / 理由是空白 → 请求体里没有 reason 字段（与原来一样）', async () => {
    const calls = stubApi();
    await api.resolveApproval('r1', 'a1', false);
    await api.resolveApproval('r1', 'a2', false, undefined, '   ');
    expect(bodyOf(calls[0])).toEqual({ approved: false });
    expect(bodyOf(calls[1])).toEqual({ approved: false });
  });

  it('批准 + 改参数（图节点）→ input 照旧带上，理由不带上', async () => {
    const calls = stubApi();
    await api.resolveApproval('r1', 'a3', true, { path: 'new.md' }, '写了也不发');
    expect(bodyOf(calls[0])).toEqual({ approved: true, input: { path: 'new.md' } });
  });
});
