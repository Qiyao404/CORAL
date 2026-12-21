import { describe, it, expect, vi } from 'vitest';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createProxyFetch, followRedirects, followRefusalText, loadUndiciWithFallback, parseNoProxy, proxyUrlFromEnv, redirectHopAllowed, shouldBypassProxy } from './proxy-fetch.mjs';

/**
 * 带代理的 fetch（技能脚本版）。守住三件事：
 *  · 代理地址的取法与 http_fetch 相同（CORAL_HTTP_PROXY 优先），否则会出现"http_fetch 抓得到、技能脚本抓不到"
 *  · 用不了代理时如实说出来（note），而不是悄悄直连让人以为代理生效了
 *  · 跳转的每一站：换主机就去查地址，同一主机端口的跳转放行
 * 真实路由用例走回环地址上的"代理桩"，不碰真实网络；域名解析由用例注入。
 */

const resolver = (table = {}, seen = []) => async host => {
  seen.push(host);
  const list = table[host];
  if (!list) throw Object.assign(new Error(`ENOTFOUND ${host}`), { code: 'ENOTFOUND' });
  return list.map(address => ({ address, family: address.includes(':') ? 6 : 4 }));
};
/** 假的代理组件：记下"每次 fetch 用了哪条通道"，不发请求 */
const fakeUndici = (log = [], calls = []) => {
  class FakeProxyAgent { constructor(opts) { log.push(opts); this.kind = 'proxy'; } close() { log.push('closed'); return Promise.resolve(); } }
  class FakeAgent { constructor() { this.kind = 'direct'; } close() { log.push('closed'); return Promise.resolve(); } }
  const fetch = async (url, init = {}) => { calls.push({ url: String(url), dispatcher: init.dispatcher }); return new Response('fake'); };
  return { ProxyAgent: FakeProxyAgent, Agent: FakeAgent, fetch };
};

describe('代理地址的取法', () => {
  it('都没设 → 没有代理', () => {
    expect(proxyUrlFromEnv({})).toBe('');
    expect(proxyUrlFromEnv({ CORAL_HTTP_PROXY: '' })).toBe('');
  });

  it('CORAL_HTTP_PROXY 优先，其次 HTTPS_PROXY、小写的 https_proxy、HTTP_PROXY、http_proxy（与 http_fetch 同一个顺序）', () => {
    expect(proxyUrlFromEnv({ CORAL_HTTP_PROXY: 'http://a:1', HTTPS_PROXY: 'http://b:2' })).toBe('http://a:1');
    expect(proxyUrlFromEnv({ HTTPS_PROXY: 'http://b:2', https_proxy: 'http://c:3' })).toBe('http://b:2');
    expect(proxyUrlFromEnv({ https_proxy: 'http://c:3', HTTP_PROXY: 'http://d:4' })).toBe('http://c:3');
    expect(proxyUrlFromEnv({ HTTP_PROXY: 'http://d:4', http_proxy: 'http://e:5' })).toBe('http://d:4');
    expect(proxyUrlFromEnv({ http_proxy: 'http://e:5' })).toBe('http://e:5');
  });
});

describe('哪些目标不走代理', () => {
  it('本机 / 内网 / 链路本地的字面量地址，以及 localhost 这类本机名 → 直连', () => {
    for (const host of ['127.0.0.1', '::1', '10.0.0.5', '192.168.1.2', '169.254.169.254', 'localhost', 'printer.local', 'my-laptop']) {
      expect(shouldBypassProxy(host, parseNoProxy('')), host).toBe(true);
    }
  });

  it('公网地址与公网主机名 → 走代理', () => {
    for (const host of ['192.0.2.10', 'example.com', 'news.google.com']) {
      expect(shouldBypassProxy(host, parseNoProxy('')), host).toBe(false);
    }
  });

  it('NO_PROXY：列出的主机（含子域）直连，* 表示全部直连；其余照常走代理', () => {
    const list = parseNoProxy(' .corp.example ,api.internal');
    expect(shouldBypassProxy('www.corp.example', list)).toBe(true);
    expect(shouldBypassProxy('corp.example', list)).toBe(true);
    expect(shouldBypassProxy('notcorp.example', list)).toBe(false);
    expect(shouldBypassProxy('api.internal', list)).toBe(true);
    expect(shouldBypassProxy('example.com', parseNoProxy('*'))).toBe(true);
    expect(shouldBypassProxy('example.com', parseNoProxy(''))).toBe(false);
  });
});

describe('createProxyFetch：代理用得上就用，用不上就如实说', () => {
  it('没设代理 → 用内置 fetch、不建代理，也不去加载代理组件', async () => {
    const log = [];
    const px = await createProxyFetch({ env: {}, loadUndici: async () => fakeUndici(log) });
    expect(px.proxyActive).toBe(false);
    expect(px.note).toBe('');
    expect(px.fetch).toBe(globalThis.fetch);
    expect(px.dispatcherFor('http://example.com/')).toBeUndefined();
    expect(log).toEqual([]);
    const spy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('x'));
    await px.request('http://example.com/');
    expect(spy).toHaveBeenCalledTimes(1);
    spy.mockRestore();
    await px.close();
  });

  it('设了代理（Node 22 及以上）→ 公网目标走代理通道，本机 / 内网 / NO_PROXY 里的目标走自己的直连通道', async () => {
    const log = [];
    const calls = [];
    const px = await createProxyFetch({
      env: { CORAL_HTTP_PROXY: 'http://127.0.0.1:7890', NO_PROXY: 'corp.example' }, loadUndici: async () => fakeUndici(log, calls), nodeVersion: '22.20.0',
    });
    expect(px.proxyActive).toBe(true);
    expect(px.note).toBe('');
    expect(log[0].uri).toBe('http://127.0.0.1:7890');
    expect(px.fetch).not.toBe(globalThis.fetch);
    const proxyAgent = px.dispatcherFor('http://example.com/page');
    expect(proxyAgent).toBeTruthy();
    expect(px.dispatcherFor('http://127.0.0.1:3001/api/memory')).toBeUndefined();
    expect(px.dispatcherFor('http://10.0.0.5/')).toBeUndefined();
    expect(px.dispatcherFor('http://www.corp.example/')).toBeUndefined();
    expect(px.dispatcherFor('https://example.com:8443/x')).toBe(proxyAgent);   // 同一条代理通道复用

    // 每个请求都带着明确的通道发出去：不靠全局通道（内置 fetch 与这个组件共用它，谁都可能改）
    await px.request('http://example.com/page', { method: 'GET' });
    await px.request('http://127.0.0.1:3001/api/memory');
    await px.request('http://www.corp.example/x');
    expect(calls.map(c => c.dispatcher.kind)).toEqual(['proxy', 'direct', 'direct']);
    expect(calls[1].dispatcher).toBe(calls[2].dispatcher);   // 直连通道也只有一条

    await px.close();
    expect(log.filter(x => x === 'closed')).toHaveLength(2);   // 代理通道、直连通道都关了
  });

  it('Node 20：代理组件加载不了 → 直连，并带上原因（不去加载，免得整个脚本崩掉）', async () => {
    const log = [];
    const px = await createProxyFetch({ env: { CORAL_HTTP_PROXY: 'http://127.0.0.1:7890' }, loadUndici: async () => { log.push('loaded'); return fakeUndici(log); }, nodeVersion: '20.18.0' });
    expect(px.proxyActive).toBe(false);
    expect(px.fetch).toBe(globalThis.fetch);
    expect(px.dispatcherFor('http://example.com/')).toBeUndefined();
    expect(log).toEqual([]);
    expect(px.note).toContain('Node 22');
    await px.close();
  });

  it('代理组件缺失（加载时抛错）→ 直连并带上原因；代理地址不合法同理', async () => {
    const missing = await createProxyFetch({ env: { HTTPS_PROXY: 'http://127.0.0.1:7890' }, loadUndici: async () => { throw new Error('Cannot find package'); }, nodeVersion: '22.20.0' });
    expect(missing.proxyActive).toBe(false);
    expect(missing.note).toContain('代理');
    const bad = await createProxyFetch({ env: { CORAL_HTTP_PROXY: 'not a url' }, loadUndici: async () => fakeUndici(), nodeVersion: '22.20.0' });
    expect(bad.proxyActive).toBe(false);
    expect(bad.note).toContain('代理');
    await missing.close();
    await bad.close();
  });
});

describe.skipIf(Number(process.versions.node.split('.')[0]) < 22)('createProxyFetch：真实路由（回环地址上的代理桩，不碰真实网络）', () => {
  it('公网目标的请求交给代理：代理收到的是完整网址', async () => {
    const seen = [];
    const proxy = createServer((req, res) => { seen.push(`${req.method} ${req.url}`); res.writeHead(200, { 'content-type': 'text/html' }); res.end('<html><body><article><p>经代理拿到的正文</p></article></body></html>'); });
    await new Promise(r => proxy.listen(0, '127.0.0.1', r));
    const port = proxy.address().port;
    const px = await createProxyFetch({ env: { CORAL_HTTP_PROXY: `http://127.0.0.1:${port}` }, nodeVersion: process.versions.node });
    try {
      const target = 'http://192.0.2.10/page?x=1';
      const res = await px.request(target);
      expect(await res.text()).toContain('经代理拿到的正文');
      expect(seen).toEqual([`GET ${target}`]);
      expect(px.proxyActive).toBe(true);
    } finally {
      await px.close();
      await new Promise(r => proxy.close(r));
    }
  });

  it('本机目标直连：代理什么都收不到', async () => {
    const seen = [];
    const target = createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<html><body><p>本机页面</p></body></html>'); });
    await new Promise(r => target.listen(0, '127.0.0.1', r));
    const targetPort = target.address().port;
    const proxy = createServer((req, res) => { seen.push(req.url); res.writeHead(500); res.end(); });
    await new Promise(r => proxy.listen(0, '127.0.0.1', r));
    const proxyPort = proxy.address().port;
    const px = await createProxyFetch({ env: { CORAL_HTTP_PROXY: `http://127.0.0.1:${proxyPort}` }, nodeVersion: process.versions.node });
    try {
      const res = await px.request(`http://127.0.0.1:${targetPort}/x`);
      expect(await res.text()).toContain('本机页面');
      expect(seen).toEqual([]);
    } finally {
      await px.close();
      await new Promise(r => proxy.close(r));
      await new Promise(r => target.close(r));
    }
  });
});

describe('加载代理组件：先按脚本自己的位置找，找不到用平台递过来的位置', () => {
  const missing = async () => { throw new Error("Cannot find package 'undici'"); };

  it('自己找不到、平台给了位置 → 按那个位置加载，建得出代理通道', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coral-proxy-hint-'));
    const file = join(dir, 'fake-undici.cjs');
    writeFileSync(file, [
      '// 测试用：冒充代理组件，记下被实例化时的参数',
      'globalThis.__coralFakeProxyAgents = globalThis.__coralFakeProxyAgents || [];',
      'module.exports = {',
      '  ProxyAgent: class { constructor(opts) { globalThis.__coralFakeProxyAgents.push(opts); } close() { return Promise.resolve(); } },',
      '  Agent: class { close() { return Promise.resolve(); } },',
      '  fetch: async () => new Response("from-hint"),',
      '};',
    ].join('\n'), 'utf8');
    try {
      const env = { CORAL_HTTP_PROXY: 'http://127.0.0.1:7890', CORAL_PROXY_MODULE: file };
      const api = await loadUndiciWithFallback({ tryLocal: missing, env });
      expect(typeof api.ProxyAgent).toBe('function');
      // 这组测的是"去哪儿加载"，不是版本门槛——版本号写死成 22，在任何 Node 版本上结论都一样（门槛另有用例）
      const px = await createProxyFetch({ env, nodeVersion: '22.20.0', loadUndici: () => loadUndiciWithFallback({ tryLocal: missing, env }) });
      expect(px.proxyActive).toBe(true);
      expect(px.note).toBe('');
      expect(globalThis.__coralFakeProxyAgents.at(-1)?.uri).toBe('http://127.0.0.1:7890');
      await px.close();
    } finally {
      delete globalThis.__coralFakeProxyAgents;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('自己找不到、平台也没给位置 → 把"找不到"抛出去（调用方据此写明"加载不了代理组件"）', async () => {
    await expect(loadUndiciWithFallback({ tryLocal: missing, env: {} })).rejects.toThrow("Cannot find package 'undici'");
    const px = await createProxyFetch({
      env: { CORAL_HTTP_PROXY: 'http://127.0.0.1:7890' }, nodeVersion: '22.20.0',
      loadUndici: () => loadUndiciWithFallback({ tryLocal: missing, env: {} }),
    });
    expect(px.proxyActive).toBe(false);
    expect(px.note).toContain('加载不了代理组件');
    await px.close();
  });

  it('自己找得到 → 不看平台给的位置', async () => {
    const api = await loadUndiciWithFallback({ tryLocal: async () => fakeUndici(), env: { CORAL_PROXY_MODULE: 'Z:/no/such/file.cjs' } });
    expect(typeof api.fetch).toBe('function');
  });
});

describe('followRedirects：发请求并跟随跳转，每一跳先查地址', () => {
  /** 假的"发一个请求"：按地址查表应答——字符串 = 302 到那里；{ status } = 只回状态码；没登记 = 200。
   *  调用超过 50 次就报错：实现要是没了跳转次数上限，这里会先于"死循环"把用例变红 */
  const fakeRequest = (script = {}) => {
    const calls = [];
    const request = async (url, init) => {
      if (calls.length >= 50) throw new Error('请求次数超过预期（跳转次数上限没生效？）');
      calls.push({ url: String(url), redirect: init.redirect });
      const step = script[String(url)];
      if (step === undefined) return new Response('ok', { status: 200 });
      if (typeof step === 'string') return new Response(null, { status: 302, headers: { location: step } });
      return new Response(null, step);
    };
    return { request, calls };
  };

  it('没有跳转：只发一次；请求里写的是"手动跟随"——跳转由这里管，不交给底层自动跟', async () => {
    const { request, calls } = fakeRequest();
    const r = await followRedirects(request, 'http://192.0.2.10/a');
    expect(r.response.status).toBe(200);
    expect(r.refused).toBeUndefined();
    expect(calls).toEqual([{ url: 'http://192.0.2.10/a', redirect: 'manual' }]);
  });

  it('同一主机的跳转照常跟随；换了主机的公网地址也跟随', async () => {
    const { request, calls } = fakeRequest({
      'http://192.0.2.10/a': '/b',
      'http://192.0.2.10/b': 'http://198.51.100.7/c',
    });
    const r = await followRedirects(request, 'http://192.0.2.10/a');
    expect(r.response.status).toBe(200);
    expect(calls.map(c => c.url)).toEqual(['http://192.0.2.10/a', 'http://192.0.2.10/b', 'http://198.51.100.7/c']);
  });

  it('跳到本机 / 内网 → 不跟：refused.kind = destination，说明是哪一类', async () => {
    const { request, calls } = fakeRequest({ 'http://192.0.2.10/a': 'http://127.0.0.1:65535/secret' });
    const r = await followRedirects(request, 'http://192.0.2.10/a');
    expect(r.response).toBeUndefined();
    expect(r.refused.kind).toBe('destination');
    expect(r.refused.verdict.category).toBe('loopback');
    expect(followRefusalText(r.refused)).toContain('本机');
    expect(calls).toHaveLength(1);   // 被拦下的那一跳没有发出去
  });

  it('跳到非 http(s) 的地址 → 不跟', async () => {
    const { request } = fakeRequest({ 'http://192.0.2.10/a': 'ftp://192.0.2.10/x' });
    const r = await followRedirects(request, 'http://192.0.2.10/a');
    expect(r.refused.kind).toBe('destination');
    expect(followRefusalText(r.refused)).toContain('不是 http(s)');
  });

  it('超过上限 → refused.kind = too-many；一共发了"上限 + 1"次就停', async () => {
    const { request, calls } = fakeRequest({ 'http://192.0.2.10/loop': '/loop' });
    const r = await followRedirects(request, 'http://192.0.2.10/loop', {}, { maxRedirects: 3 });
    expect(r.refused.kind).toBe('too-many');
    expect(followRefusalText(r.refused)).toContain('重定向超过 3 跳');
    expect(calls).toHaveLength(4);
  });

  it('跳转地址不合法 → refused.kind = invalid-location', async () => {
    const { request } = fakeRequest({ 'http://192.0.2.10/a': 'http://[::1' });
    const r = await followRedirects(request, 'http://192.0.2.10/a');
    expect(r.refused.kind).toBe('invalid-location');
    expect(followRefusalText(r.refused)).toContain('跳转地址无效');
  });

  it('3xx 却没给去向 → 把这个响应原样返回，由调用方按状态码处理', async () => {
    const { request, calls } = fakeRequest({ 'http://192.0.2.10/a': { status: 302 } });
    const r = await followRedirects(request, 'http://192.0.2.10/a');
    expect(r.refused).toBeUndefined();
    expect(r.response.status).toBe(302);
    expect(calls).toHaveLength(1);
  });

  it('每跟一跳调用一次 onHop（脚本拿它写日志）', async () => {
    const { request } = fakeRequest({ 'http://192.0.2.10/a': '/b' });
    const hops = [];
    await followRedirects(request, 'http://192.0.2.10/a', {}, { onHop: next => hops.push(next.host) });
    expect(hops).toEqual(['192.0.2.10']);
  });

  it('发请求时带上的请求头与超时信号每一跳都原样带着', async () => {
    const inits = [];
    const request = async (url, init) => { inits.push(init); return new Response('ok'); };
    const controller = new AbortController();
    await followRedirects(request, 'http://192.0.2.10/a', { headers: { 'User-Agent': 'x' }, signal: controller.signal });
    expect(inits[0].headers).toEqual({ 'User-Agent': 'x' });
    expect(inits[0].signal).toBe(controller.signal);
  });
});

describe('跳转的每一站', () => {
  it('同一主机（端口也相同）的跳转 → 放行，不去查域名解析', async () => {
    const seen = [];
    const v = await redirectHopAllowed('http://10.0.0.1/a', 'http://10.0.0.1/b?x=1', { resolve: resolver({}, seen) });
    expect(v).toEqual({ ok: true });
    expect(seen).toEqual([]);
  });

  it('换了主机 → 查地址：本机 / 内网 / 链路本地 / 本机名一律拒绝，并说明是哪一类', async () => {
    const cases = [
      ['http://127.0.0.1:65535/secret', 'loopback'],
      ['http://10.0.0.2/x', 'private'],
      ['http://169.254.169.254/latest/meta-data', 'link-local'],
      ['http://localhost:8080/x', 'local-name'],
    ];
    for (const [to, category] of cases) {
      const v = await redirectHopAllowed('http://10.0.0.1/a', to);
      expect(v.ok, to).toBe(false);
      expect(v.category, to).toBe(category);
    }
    // 同一主机的另一个端口也不算"同一站"（服务可能完全不同）→ 照样查 → 是内网地址 → 拒
    expect((await redirectHopAllowed('http://10.0.0.1/a', 'http://10.0.0.1:8080/b')).ok).toBe(false);
  });

  it('换了主机且解析到公网 → 放行；解析到内网 → 拒', async () => {
    const ok = await redirectHopAllowed('https://example.com/a', 'https://cdn.example.net/b', { resolve: resolver({ 'cdn.example.net': ['192.0.2.10'] }) });
    expect(ok).toEqual({ ok: true });
    const bad = await redirectHopAllowed('https://example.com/a', 'https://evil.example.net/b', { resolve: resolver({ 'evil.example.net': ['10.0.0.9', '192.0.2.10'] }) });
    expect(bad).toEqual({ ok: false, category: 'private', host: 'evil.example.net' });
  });

  it('跳到非 http(s) 的地址（ftp / file / data）→ 拒', async () => {
    for (const to of ['ftp://example.com/x', 'file:///etc/passwd', 'data:text/html,hi', 'javascript:alert(1)']) {
      const v = await redirectHopAllowed('http://example.com/a', to);
      expect(v.ok, to).toBe(false);
      expect(v.category, to).toBe('scheme');
    }
  });
});
