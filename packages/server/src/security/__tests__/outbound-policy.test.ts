import { describe, it, expect, afterEach } from 'vitest';
import {
  classifyAddress, isBlockedAddress, checkDestination, extractHttpUrls,
  setAddressResolverForTests,
  type AddressResolver, type HttpFetchPolicy,
} from '../outbound-policy.js';
import { PERMISSIVE_RESOLVER } from '../../test-setup.js';

/**
 * 出站目的地检查（2026-12-17）：联网工具（http_fetch、带 URL 入参的脚本技能）默认不访问
 * 本机 / 内网 / 链路本地 / 云元数据地址，重定向的每一跳都查；需要访问本地服务时用白名单放开。
 * 这一层独立于"自我标记"：标记挡的是"写自己的接口"，这一层挡的是"读到不该读的本地服务"。
 */

const DENY: HttpFetchPolicy = { allowPrivate: false, allowedHosts: [] };
const ALLOW_ALL: HttpFetchPolicy = { allowPrivate: true, allowedHosts: [] };

function resolver(table: Record<string, string[]>, onLookup?: (host: string) => void): AddressResolver {
  return async host => {
    onLookup?.(host);
    const list = table[host];
    if (!list) throw Object.assign(new Error(`ENOTFOUND ${host}`), { code: 'ENOTFOUND' });
    return list.map(address => ({ address, family: address.includes(':') ? 6 : 4 }));
  };
}

const check = (url: string, policy: HttpFetchPolicy = DENY, table: Record<string, string[]> = { example: [] }) =>
  checkDestination(new URL(url), policy, resolver(table));

// 每条用例之后恢复成"都解析到公网"的桩（而不是系统解析）——这个文件里后面的用例还要用 http_fetch 的默认解析器
afterEach(() => { setAddressResolverForTests(PERMISSIVE_RESOLVER); });

describe('地址分类（字面量 IP）', () => {
  const blocked: Array<[string, string]> = [
    ['127.0.0.1', 'loopback'], ['127.8.8.8', 'loopback'], ['::1', 'loopback'], ['::ffff:127.0.0.1', 'loopback'],
    ['10.0.0.1', 'private'], ['10.255.255.254', 'private'],
    ['172.16.0.1', 'private'], ['172.31.255.255', 'private'],
    ['192.168.0.1', 'private'], ['192.168.1.20', 'private'],
    ['::ffff:192.168.1.20', 'private'], ['::ffff:10.1.2.3', 'private'],
    ['fc00::1', 'private'], ['fd12:3456::1', 'private'],
    ['100.64.0.1', 'private'], ['100.127.255.255', 'private'],
    ['169.254.169.254', 'link-local'], ['169.254.0.1', 'link-local'], ['fe80::1', 'link-local'], ['fe80::1%eth0', 'link-local'],
    ['0.0.0.0', 'unspecified'], ['::', 'unspecified'], ['0.1.2.3', 'unspecified'],
  ];
  const publicAddrs = ['8.8.8.8', '1.1.1.1', '172.32.0.1', '172.15.255.255', '192.169.0.1', '100.63.255.255', '100.128.0.1', '169.253.0.1', '2606:4700::1111', '::ffff:8.8.8.8', '2001:db8::1'];

  for (const [ip, category] of blocked) {
    it(`${ip} → ${category}`, () => { expect(classifyAddress(ip)).toBe(category); });
  }
  for (const ip of publicAddrs) {
    it(`${ip} → public`, () => { expect(classifyAddress(ip)).toBe('public'); });
  }
  it('不是 IP 的字符串按 public 处理（分类器只管 IP，主机名另有规则）', () => {
    expect(classifyAddress('example.com')).toBe('public');
    expect(isBlockedAddress('example.com')).toBe(false);
  });
});

describe('目的地检查：字面量与主机名规则', () => {
  const blockedCases: Array<[string, string]> = [
    ['http://127.0.0.1:3001/api/hooks/test', 'loopback'],
    ['http://127.1/', 'loopback'],                       // URL 解析器把缩写归一成 127.0.0.1
    ['http://2130706433/', 'loopback'],                  // 十进制写法
    ['http://0x7f.0.0.1/', 'loopback'],                  // 十六进制写法
    ['http://0177.0.0.1/', 'loopback'],                  // 八进制写法
    ['http://[::1]:3001/', 'loopback'],
    ['http://[::ffff:127.0.0.1]/', 'loopback'],
    ['http://localhost:3001/', 'local-name'],
    ['http://LOCALHOST./', 'local-name'],                // 大小写与末尾的点
    ['http://api.localhost/', 'local-name'],
    ['http://printer.local/', 'local-name'],
    ['http://svc.internal/', 'local-name'],
    ['http://nas.home.arpa/', 'local-name'],
    ['http://intranet/', 'intranet-name'],               // 单段主机名（内网习惯写法）
    ['http://10.0.0.5:8080/', 'private'],
    ['http://192.168.1.1/', 'private'],
    ['http://172.20.10.2/', 'private'],
    ['http://169.254.169.254/latest/meta-data/', 'link-local'],
    ['http://0.0.0.0:3001/', 'unspecified'],
  ];
  for (const [url, category] of blockedCases) {
    it(`${url} 被拒（${category}），且不去查 DNS`, async () => {
      const lookups: string[] = [];
      const v = await checkDestination(new URL(url), DENY, resolver({ _: ['8.8.8.8'] }, h => lookups.push(h)));
      expect(v.ok).toBe(false);
      if (!v.ok) expect(v.category).toBe(category);
      expect(lookups).toEqual([]);
    });
  }

  const allowed = ['https://example.com/', 'http://example.com:8080/a?b=1', 'https://8.8.8.8/', 'https://172.32.0.1/', 'https://sub.example.co.uk/'];
  for (const url of allowed) {
    it(`${url} 放行`, async () => { expect((await check(url)).ok).toBe(true); });
  }
});

describe('目的地检查：域名解析后的地址', () => {
  it('域名解析到回环地址 → 拒（解析结果里有一条命中就算）', async () => {
    const v = await check('http://evil.test/', DENY, { 'evil.test': ['93.184.216.34', '127.0.0.1'] });
    expect(v.ok).toBe(false);
    if (!v.ok) { expect(v.category).toBe('loopback'); expect(v.host).toBe('evil.test'); }
  });

  it('域名解析到内网地址 → 拒', async () => {
    const v = await check('http://intranet.example/', DENY, { 'intranet.example': ['10.1.1.1'] });
    expect(v.ok).toBe(false);
  });

  it('域名解析到公网地址 → 放行', async () => {
    const v = await check('http://ok.test/', DENY, { 'ok.test': ['93.184.216.34'] });
    expect(v.ok).toBe(true);
    if (v.ok) { expect(v.host).toBe('ok.test'); expect(v.port).toBe(80); }
  });

  it('解析失败不拦（查不到不等于违规——请求自己会失败；走代理时本地解析本来就可能不可用）', async () => {
    const v = await check('http://nowhere.test/', DENY, {});
    expect(v.ok).toBe(true);
  });

  it('默认解析器可替换（测试注入；换掉之后 checkDestination 用的是注入的那个）', async () => {
    const lookups: string[] = [];
    setAddressResolverForTests(resolver({ 'injected.test': ['127.0.0.1'] }, h => lookups.push(h)));
    const v = await checkDestination(new URL('http://injected.test/'), DENY);
    expect(v.ok).toBe(false);
    expect(lookups).toEqual(['injected.test']);
  });
});

describe('白名单与总开关', () => {
  it('host:port 精确放行：同一主机的其它端口仍然被拒', async () => {
    const policy: HttpFetchPolicy = { allowPrivate: false, allowedHosts: ['localhost:11434'] };
    expect((await check('http://localhost:11434/api/tags', policy)).ok).toBe(true);
    expect((await check('http://localhost:3001/api/hooks/test', policy)).ok).toBe(false);
  });

  it('只写 host（不带端口）→ 该主机的所有端口放行', async () => {
    const policy: HttpFetchPolicy = { allowPrivate: false, allowedHosts: ['NAS.local'] };
    expect((await check('http://nas.local:5000/', policy)).ok).toBe(true);
    expect((await check('http://nas.local:8080/', policy)).ok).toBe(true);
    expect((await check('http://other.local/', policy)).ok).toBe(false);
  });

  it('白名单对解析到内网的域名同样生效', async () => {
    const policy: HttpFetchPolicy = { allowPrivate: false, allowedHosts: ['intranet.example'] };
    expect((await check('http://intranet.example/', policy, { 'intranet.example': ['10.1.1.1'] })).ok).toBe(true);
  });

  it('总开关：allowPrivate=true 时全部放行', async () => {
    for (const url of ['http://127.0.0.1:3001/', 'http://localhost/', 'http://169.254.169.254/', 'http://10.0.0.1/']) {
      expect((await check(url, ALLOW_ALL)).ok).toBe(true);
    }
  });
});

describe('从入参里找出网址（脚本技能的入参检查用）', () => {
  it('顶层字符串、数组里的字符串都能找到；非 http(s) 的不算', () => {
    const urls = extractHttpUrls({ url: 'http://127.0.0.1:3001/x', urls: ['https://a.test/', 'not a url', 42], n: 7, nested: { deep: 'http://10.0.0.1/' } });
    expect(urls.map(u => u.href)).toEqual(['http://127.0.0.1:3001/x', 'https://a.test/']);
  });

  it('入参不是对象、或没有网址 → 空数组', () => {
    expect(extractHttpUrls(undefined)).toEqual([]);
    expect(extractHttpUrls('http://x/')).toEqual([]);
    expect(extractHttpUrls({ q: '天气' })).toEqual([]);
  });
});
