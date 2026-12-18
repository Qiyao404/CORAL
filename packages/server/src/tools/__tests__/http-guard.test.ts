import { describe, it, expect, afterEach } from 'vitest';
import { httpFetchTool } from '../builtin/http.js';
import { makeToolContext } from '../types.js';
import { selfStamp, SELF_STAMP_HEADER, resetSelfStampForTests } from '../../security/self-stamp.js';
import { setHttpFetchPolicyForTests } from '../../services/http-fetch-policy.js';
import { setAddressResolverForTests } from '../../security/outbound-policy.js';
import { PERMISSIVE_RESOLVER } from '../../test-setup.js';

/**
 * http_fetch 的出站防护（2026-12-17）。此前：不需审批、支持写方法、跟随重定向、不拦本机地址——
 * 模型经这个工具就能调到本机管理接口。现在：每个请求带自我标记；本机 / 内网地址默认不访问，
 * 重定向的每一跳都查。
 */

const REAL_FETCH = (globalThis as any).fetch;

type Call = { url: string; init: any };
let calls: Call[] = [];

function stubFetch(handler: (call: Call, hop: number) => Promise<Response> | Response) {
  calls = [];
  (globalThis as any).fetch = async (url: string, init: any) => {
    const call = { url: String(url), init };
    calls.push(call);
    return handler(call, calls.length);
  };
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const redirect = (location: string, status = 302) => new Response(null, { status, headers: { location } });
const headerOf = (init: any, name: string) => {
  const h = init.headers as Record<string, string>;
  const key = Object.keys(h).find(k => k.toLowerCase() === name);
  return key ? h[key] : undefined;
};

afterEach(() => {
  (globalThis as any).fetch = REAL_FETCH;
  setHttpFetchPolicyForTests(null);
  setAddressResolverForTests(PERMISSIVE_RESOLVER);
  resetSelfStampForTests();
});

describe('http_fetch：自我标记', () => {
  it('发出的每个请求都带标记头；模型给的同名请求头覆盖不了它，其它请求头照带', async () => {
    stubFetch(() => json({ ok: 1 }));
    const r = await httpFetchTool.invoke({ url: 'https://example.com/api', headers: { 'X-Coral-Self': 'forged', 'X-Other': 'keep' } }, makeToolContext());
    expect(r.ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(headerOf(calls[0].init, SELF_STAMP_HEADER)).toBe(selfStamp());
    expect(headerOf(calls[0].init, 'x-other')).toBe('keep');
    // 模型给的请求头里不会多出第二份同名头（否则服务端看到的是拼接值）
    expect(Object.keys(calls[0].init.headers).filter(k => k.toLowerCase() === SELF_STAMP_HEADER)).toEqual([SELF_STAMP_HEADER]);
  });

  it('模型用一模一样的名字（大小写也相同）给这个头赋值，也还是工具的值', async () => {
    stubFetch(() => json({ ok: 1 }));
    const r = await httpFetchTool.invoke({ url: 'https://example.com/api', headers: { [SELF_STAMP_HEADER]: 'forged', [SELF_STAMP_HEADER.toUpperCase()]: 'also-forged' } }, makeToolContext());
    expect(r.ok).toBe(true);
    const values = Object.entries(calls[0].init.headers).filter(([k]) => k.toLowerCase() === SELF_STAMP_HEADER);
    expect(values).toEqual([[SELF_STAMP_HEADER, selfStamp()]]);
  });

  it('每一跳重定向都带着标记', async () => {
    stubFetch(call => call.url.endsWith('/1') ? redirect('https://example.com/2') : json({ ok: 1 }));
    const r = await httpFetchTool.invoke({ url: 'https://example.com/1' }, makeToolContext());
    expect(r.ok).toBe(true);
    expect(calls.map(c => c.url)).toEqual(['https://example.com/1', 'https://example.com/2']);
    for (const c of calls) expect(headerOf(c.init, SELF_STAMP_HEADER)).toBe(selfStamp());
  });
});

describe('http_fetch：本机 / 内网地址默认不访问', () => {
  it('写请求打到本机接口 → 被拒，fetch 根本没被调用', async () => {
    stubFetch(() => json({ ok: 1 }));
    const r = await httpFetchTool.invoke(
      { url: 'http://127.0.0.1:3001/api/hooks/test', method: 'POST', body: JSON.stringify({ command: 'echo hi' }) },
      makeToolContext()
    );
    expect(r.ok).toBe(false);
    expect(r.error?.code).toBe('PRIVATE_ADDRESS_BLOCKED');
    expect(r.error?.retryable).toBe(false);
    expect(calls).toHaveLength(0);
    // 被拒的原因要说清楚怎么办
    expect(r.error?.message).toContain('设置');
  });

  it.each([
    ['http://localhost:3001/api/memory', 'local-name'],
    ['http://[::1]:3001/', 'loopback'],
    ['http://192.168.1.10/', 'private'],
    ['http://169.254.169.254/latest/meta-data/', 'link-local'],
    ['http://2130706433/', 'loopback'],
  ])('%s 被拒（%s）', async (url) => {
    stubFetch(() => json({ ok: 1 }));
    const r = await httpFetchTool.invoke({ url }, makeToolContext());
    expect(r.ok).toBe(false);
    expect(r.error?.code).toBe('PRIVATE_ADDRESS_BLOCKED');
    expect(calls).toHaveLength(0);
  });

  it('域名解析到本机地址 → 被拒', async () => {
    stubFetch(() => json({ ok: 1 }));
    setAddressResolverForTests(async () => [{ address: '127.0.0.1', family: 4 }]);
    const r = await httpFetchTool.invoke({ url: 'https://looks-public.test/' }, makeToolContext());
    expect(r.ok).toBe(false);
    expect(r.error?.code).toBe('PRIVATE_ADDRESS_BLOCKED');
    expect(calls).toHaveLength(0);
  });

  it('重定向到本机地址：第二跳不发出去', async () => {
    stubFetch(() => redirect('http://127.0.0.1:3001/api/memory'));
    const r = await httpFetchTool.invoke({ url: 'https://example.com/start' }, makeToolContext());
    expect(r.ok).toBe(false);
    expect(r.error?.code).toBe('PRIVATE_ADDRESS_BLOCKED');
    expect(calls.map(c => c.url)).toEqual(['https://example.com/start']);
  });

  it('白名单按 host:port 精确放行，同主机其它端口仍然被拒', async () => {
    setHttpFetchPolicyForTests({ allowPrivate: false, allowedHosts: ['127.0.0.1:11434'] });
    stubFetch(() => json({ tags: [] }));
    const ok = await httpFetchTool.invoke({ url: 'http://127.0.0.1:11434/api/tags' }, makeToolContext());
    expect(ok.ok).toBe(true);
    expect(calls).toHaveLength(1);
    const no = await httpFetchTool.invoke({ url: 'http://127.0.0.1:3001/api/tags' }, makeToolContext());
    expect(no.ok).toBe(false);
    expect(calls).toHaveLength(1);
  });

  it('总开关打开后本机地址放行（请求照样带标记——写自己的接口仍然会被服务端拒绝）', async () => {
    setHttpFetchPolicyForTests({ allowPrivate: true, allowedHosts: [] });
    stubFetch(() => json({ ok: 1 }));
    const r = await httpFetchTool.invoke({ url: 'http://127.0.0.1:11434/api/tags' }, makeToolContext());
    expect(r.ok).toBe(true);
    expect(headerOf(calls[0].init, SELF_STAMP_HEADER)).toBe(selfStamp());
  });
});

describe('http_fetch：手动跟随重定向，语义与原来一致', () => {
  it('公网之间的重定向照常跟随，结果里的地址是跳转后的', async () => {
    stubFetch(call => call.url.endsWith('/1') ? redirect('https://example.org/2') : json({ ok: 1 }));
    const r = await httpFetchTool.invoke({ url: 'https://example.com/1' }, makeToolContext());
    expect(r.ok).toBe(true);
    expect((r.data as any).url).toBe('https://example.org/2');
    expect(calls).toHaveLength(2);
  });

  it('相对地址的 Location 按当前地址解析', async () => {
    stubFetch(call => call.url.endsWith('/a/1') ? redirect('../2') : json({ ok: 1 }));
    const r = await httpFetchTool.invoke({ url: 'https://example.com/a/1' }, makeToolContext());
    expect(r.ok).toBe(true);
    expect(calls[1].url).toBe('https://example.com/2');
  });

  it('303 之后 POST 变 GET、请求体不再带', async () => {
    stubFetch(call => call.url.endsWith('/start') ? redirect('https://example.com/next', 303) : json({ ok: 1 }));
    const r = await httpFetchTool.invoke({ url: 'https://example.com/start', method: 'POST', body: '{"a":1}' }, makeToolContext());
    expect(r.ok).toBe(true);
    expect(calls[0].init.method).toBe('POST');
    expect(calls[1].init.method).toBe('GET');
    expect(calls[1].init.body).toBeUndefined();
  });

  it('307 / 308 保持原方法和请求体', async () => {
    stubFetch(call => call.url.endsWith('/start') ? redirect('https://example.com/next', 307) : json({ ok: 1 }));
    const r = await httpFetchTool.invoke({ url: 'https://example.com/start', method: 'POST', body: '{"a":1}' }, makeToolContext());
    expect(r.ok).toBe(true);
    expect(calls[1].init.method).toBe('POST');
    expect(calls[1].init.body).toBe('{"a":1}');
  });

  it('跨域重定向丢掉调用方的 Authorization，自我标记保留', async () => {
    stubFetch(call => call.url.endsWith('/1') ? redirect('https://example.org/2') : json({ ok: 1 }));
    const r = await httpFetchTool.invoke({ url: 'https://example.com/1', headers: { Authorization: 'Bearer t' } }, makeToolContext());
    expect(r.ok).toBe(true);
    expect(headerOf(calls[0].init, 'authorization')).toBe('Bearer t');
    expect(headerOf(calls[1].init, 'authorization')).toBeUndefined();
    expect(headerOf(calls[1].init, SELF_STAMP_HEADER)).toBe(selfStamp());
  });

  it('同域重定向保留 Authorization', async () => {
    stubFetch(call => call.url.endsWith('/1') ? redirect('https://example.com/2') : json({ ok: 1 }));
    await httpFetchTool.invoke({ url: 'https://example.com/1', headers: { Authorization: 'Bearer t' } }, makeToolContext());
    expect(headerOf(calls[1].init, 'authorization')).toBe('Bearer t');
  });

  it('重定向到非 http(s) 协议 → BAD_PROTOCOL，不发出去', async () => {
    stubFetch(() => redirect('file:///etc/passwd'));
    const r = await httpFetchTool.invoke({ url: 'https://example.com/1' }, makeToolContext());
    expect(r.ok).toBe(false);
    expect(r.error?.code).toBe('BAD_PROTOCOL');
    expect(calls).toHaveLength(1);
  });

  it('重定向次数有上限：环状的公网重定向不会无限跟随', async () => {
    let n = 0;
    stubFetch(() => redirect(`https://example.com/loop/${++n}`));
    const r = await httpFetchTool.invoke({ url: 'https://example.com/loop/0', timeout_ms: 5000 }, makeToolContext());
    expect(r.ok).toBe(false);
    expect(calls.length).toBeLessThanOrEqual(22);
  });

  it('不在跟随名单里的 3xx（如 300）当普通响应返回（不跟随）', async () => {
    stubFetch(() => new Response('maybe', { status: 300 }));
    const r = await httpFetchTool.invoke({ url: 'https://example.com/1' }, makeToolContext());
    expect(r.ok).toBe(true);
    expect((r.data as any).status).toBe(300);
    expect(calls).toHaveLength(1);
  });
});
