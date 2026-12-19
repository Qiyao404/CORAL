import { describe, it, expect } from 'vitest';
import { classifyAddress, classifyHostName, checkDestination } from './outbound-guard.mjs';

/**
 * 出站目的地检查（技能脚本版，零依赖）。给"网址不是来自入参"的技能脚本用——
 * web-search 抓搜索结果页：网址来自搜索引擎，技能执行器那一道入参网址检查看不到它，脚本得自己查。
 *
 * 规则与平台那份（packages/server/src/security/outbound-policy.ts）同款；两份实现对同一张地址表
 * 给出的结论是否一致，由平台那份测试里的对照用例盯着（security/__tests__/outbound-policy.test.ts）。
 * 这里不查真实域名解析——解析器由用例注入。
 */

function resolver(table = {}, seen = []) {
  return async host => {
    seen.push(host);
    const list = table[host];
    if (!list) throw Object.assign(new Error(`ENOTFOUND ${host}`), { code: 'ENOTFOUND' });
    return list.map(address => ({ address, family: address.includes(':') ? 6 : 4 }));
  };
}
const check = async (url, table = {}, allowedHosts = []) => {
  const seen = [];
  const verdict = await checkDestination(url, { allowedHosts, resolve: resolver(table, seen) });
  return { verdict, seen };
};

describe('出站目的地检查（技能脚本版）· 字面量地址与主机名', () => {
  const cases = [
    ['http://127.0.0.1:3001/api/memory', 'loopback'],
    ['http://[::1]:8080/', 'loopback'],
    ['http://192.168.1.5/', 'private'],
    ['http://10.0.0.1/', 'private'],
    ['http://169.254.169.254/latest/meta-data', 'link-local'],
    ['http://localhost:3001/', 'local-name'],
    ['http://printer.local/', 'local-name'],
    ['http://db.internal/', 'local-name'],
    ['http://intranet-host/', 'intranet-name'],
  ];
  for (const [url, category] of cases) {
    it(`${url} → 拒（${category}），不去查域名解析`, async () => {
      const { verdict, seen } = await check(url);
      expect(verdict.ok).toBe(false);
      expect(verdict.category).toBe(category);
      expect(seen).toEqual([]);
    });
  }

  it('公网字面量地址放行；主机名归一（大小写、末尾的点、IPv6 去方括号）', async () => {
    expect((await check('http://93.184.216.34/x')).verdict).toEqual({ ok: true, host: '93.184.216.34', port: 80 });
    expect((await check('HTTP://EXAMPLE.COM./Page')).verdict).toEqual({ ok: true, host: 'example.com', port: 80 });
    expect((await check('https://example.com:8443/')).verdict).toEqual({ ok: true, host: 'example.com', port: 8443 });
  });

  it('classifyHostName：只凭主机名判得出的类别；公网域名与公网 IP 返回 null', () => {
    expect(classifyHostName('localhost')).toBe('local-name');
    expect(classifyHostName('8.8.8.8')).toBeNull();
    expect(classifyHostName('example.com')).toBeNull();
    expect(classifyHostName('192.168.0.2')).toBe('private');
  });

  it('classifyAddress：不是 IP 的字符串按 public 处理（主机名另有规则）', () => {
    expect(classifyAddress('example.com')).toBe('public');
    expect(classifyAddress('[fe80::1%eth0]')).toBe('link-local');
  });
});

describe('出站目的地检查（技能脚本版）· 域名解析之后的地址', () => {
  it('域名解析到公网 + 回环各一条 → 拒（结果里有一条命中就算），并且查的是这个主机名', async () => {
    const { verdict, seen } = await check('http://evil.example/x', { 'evil.example': ['93.184.216.34', '127.0.0.1'] });
    expect(verdict).toEqual({ ok: false, host: 'evil.example', category: 'loopback' });
    expect(seen).toEqual(['evil.example']);
  });

  it('域名解析到内网地址 → 拒；全部是公网地址 → 放行', async () => {
    expect((await check('http://inside.example/', { 'inside.example': ['10.0.0.5'] })).verdict.ok).toBe(false);
    expect((await check('http://ok.example/', { 'ok.example': ['93.184.216.34', '2606:4700::1111'] })).verdict.ok).toBe(true);
  });

  it('解析失败不拦（查不到不等于违规——请求自己会失败）', async () => {
    expect((await check('http://nowhere.example/')).verdict.ok).toBe(true);
  });

  it('不传解析器时用系统解析：字面量地址不依赖解析，照样拒', async () => {
    const verdict = await checkDestination('http://127.0.0.1:3001/api/memory');
    expect(verdict.ok).toBe(false);
    expect(verdict.category).toBe('loopback');
  });
});

describe('出站目的地检查（技能脚本版）· 放行名单', () => {
  const local = { 'mirror.example': ['127.0.0.1'] };

  it('host:port 精确放行：同一主机的其它端口仍然被拒；只写 host → 该主机所有端口放行', async () => {
    expect((await check('http://127.0.0.1:3001/api/memory', {}, ['127.0.0.1:3001'])).verdict.ok).toBe(true);
    expect((await check('http://127.0.0.1:3002/api/memory', {}, ['127.0.0.1:3001'])).verdict.ok).toBe(false);
    expect((await check('http://127.0.0.1:3002/api/memory', {}, ['127.0.0.1'])).verdict.ok).toBe(true);
  });

  it('名单对解析到回环地址的域名同样生效', async () => {
    expect((await check('http://mirror.example/x', local, ['mirror.example'])).verdict.ok).toBe(true);
    expect((await check('http://mirror.example/x', local, ['other.example'])).verdict.ok).toBe(false);
  });

  it('名单条目不像 host / host:port → 不算数', async () => {
    for (const bad of ['127.0.0.1:*', '127.0.0.1/abc', 'http://127.0.0.1', '127.0.0.1:99999']) {
      expect((await check('http://127.0.0.1:3001/api/memory', {}, [bad])).verdict.ok, bad).toBe(false);
    }
  });
});
