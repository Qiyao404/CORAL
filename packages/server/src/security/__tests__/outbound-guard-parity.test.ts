import { describe, it, expect } from 'vitest';
import {
  classifyAddress, classifyHostName, checkDestination, blockedMessage,
  type AddressResolver, type BlockedCategory, type HttpFetchPolicy,
} from '../outbound-policy.js';

/**
 * 对照用例：技能脚本里那份目的地检查（skills/_lib/outbound-guard.mjs）与平台这份（outbound-policy.ts）
 * 对同一张地址表、同一批网址必须给出相同结论。
 *
 * 为什么会有两份：web-search 抓搜索结果页时，网址来自搜索引擎而不是入参，平台这一层看不到它——
 * 技能脚本是独立进程、零依赖，带不进平台的 TS 模块，只能自己带一份同款规则。
 * 两份规则各改各的就会走样（一边放行的地址另一边拒），所以用同一批输入把两边钉在一起。
 */

// 技能库是零依赖的 .mjs，没有类型声明——按文件地址动态 import（变量拼路径即可，不必给技能库配 .d.mts）
const LIB = new URL('../../../../../skills/_lib/outbound-guard.mjs', import.meta.url).href;
type Verdict = { ok: true; host: string; port: number } | { ok: false; host: string; category: string };
interface SkillGuard {
  classifyAddress(ip: string): string;
  classifyHostName(host: string): string | null;
  CATEGORY_LABEL: Record<string, string>;
  checkDestination(url: string, opts?: { allowedHosts?: string[]; resolve?: AddressResolver }): Promise<Verdict>;
}
const guard = (await import(LIB)) as SkillGuard;

const DENY: HttpFetchPolicy = { allowPrivate: false, allowedHosts: [] };

function resolver(table: Record<string, string[]>): AddressResolver {
  return async host => {
    const list = table[host];
    if (!list) throw Object.assign(new Error(`ENOTFOUND ${host}`), { code: 'ENOTFOUND' });
    return list.map(address => ({ address, family: address.includes(':') ? 6 : 4 }));
  };
}
/** 只比"结论"本身：放行与否、主机、端口 / 类别（平台那份被拒时还带一个错误码，技能库那份用不上，不比） */
const norm = (v: { ok: boolean; host: string; port?: number; category?: string }): Verdict =>
  v.ok ? { ok: true, host: v.host, port: v.port as number } : { ok: false, host: v.host, category: v.category as string };
/** 同一个网址、同一份解析表、同一份放行名单，分别交给平台那份和技能脚本那份 */
async function both(url: string, policy: HttpFetchPolicy = DENY, table: Record<string, string[]> = {}) {
  const platform = await checkDestination(new URL(url), policy, resolver(table));
  const skill = await guard.checkDestination(url, { allowedHosts: policy.allowedHosts, resolve: resolver(table) });
  return { platform: norm(platform), skill: norm(skill) };
}

// ─── 同一张表 ────────────────────────────────────────────────────────────────
const BLOCKED: Array<[string, string]> = [
  ['127.0.0.1', 'loopback'], ['127.8.8.8', 'loopback'], ['::1', 'loopback'], ['::ffff:127.0.0.1', 'loopback'],
  ['10.0.0.1', 'private'], ['10.255.255.254', 'private'],
  ['172.16.0.1', 'private'], ['172.31.255.255', 'private'],
  ['192.168.0.1', 'private'], ['192.168.1.20', 'private'],
  ['::ffff:192.168.1.20', 'private'], ['::ffff:10.1.2.3', 'private'],
  ['fc00::1', 'private'], ['fd12:3456::1', 'private'],
  ['100.64.0.1', 'private'], ['100.127.255.255', 'private'],
  ['169.254.169.254', 'link-local'], ['169.254.0.1', 'link-local'], ['fe80::1', 'link-local'], ['fe80::1%eth0', 'link-local'],
  ['0.0.0.0', 'unspecified'], ['::', 'unspecified'], ['0.1.2.3', 'unspecified'],
  ['64:ff9b::7f00:1', 'loopback'],          // NAT64 里嵌着 127.0.0.1
  ['::127.0.0.1', 'loopback'],              // 已弃用的兼容写法
  ['2002:c0a8:101::1', 'private'],          // 6to4 里嵌着 192.168.1.1
];
const PUBLIC = [
  '8.8.8.8', '1.1.1.1', '172.32.0.1', '172.15.255.255', '192.169.0.1', '100.63.255.255', '100.128.0.1',
  '169.253.0.1', '2606:4700::1111', '::ffff:8.8.8.8', '2001:db8::1', '64:ff9b::808:808', '2002:808:808::1',
];

const BLOCKED_URLS: Array<[string, string]> = [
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
const ALLOWED_URLS = ['https://example.com/', 'http://example.com:8080/a?b=1', 'https://8.8.8.8/', 'https://172.32.0.1/', 'https://sub.example.co.uk/'];
const RESOLVED: Array<[string, Record<string, string[]>]> = [
  ['http://evil.test/', { 'evil.test': ['93.184.216.34', '127.0.0.1'] }],
  ['http://intranet.example/', { 'intranet.example': ['10.1.1.1'] }],
  ['http://ok.test/', { 'ok.test': ['93.184.216.34'] }],
  ['http://nowhere.test/', {}],
];

describe('对照 · 平台的目的地检查 ↔ 技能脚本里那份同款检查', () => {
  it('前提：两份实现都真的被加载了，而且各自认得"本机地址该拒"', async () => {
    expect(classifyAddress('127.0.0.1')).toBe('loopback');
    expect(guard.classifyAddress('127.0.0.1')).toBe('loopback');
    expect((await both('http://127.0.0.1:3001/')).platform.ok).toBe(false);
    expect((await both('http://8.8.8.8/')).skill.ok).toBe(true);
  });

  it('字面量地址分类：同一张表（禁入 ' + BLOCKED.length + ' 条、公网 ' + PUBLIC.length + ' 条）两边结论相同', () => {
    for (const [ip, category] of BLOCKED) {
      expect(classifyAddress(ip), ip).toBe(category);
      expect(guard.classifyAddress(ip), ip).toBe(category);
    }
    for (const ip of PUBLIC) {
      expect(classifyAddress(ip), ip).toBe('public');
      expect(guard.classifyAddress(ip), ip).toBe('public');
    }
  });

  it('只凭主机名能判的类别：两边相同', () => {
    for (const host of ['localhost', 'localhost.', 'api.localhost', 'printer.local', 'svc.internal', 'nas.home.arpa', 'intranet', 'example.com', '8.8.8.8', '192.168.0.2', 'sub.example.co.uk', '', '[::1]']) {
      expect(guard.classifyHostName(host), host).toBe(classifyHostName(host));
    }
  });

  it('完整判定（字面量 / 主机名 / 域名解析后）逐个网址对照，返回值完全相同', async () => {
    const verdicts: Verdict[] = [];
    for (const [url] of BLOCKED_URLS) {
      const { platform, skill } = await both(url);
      expect(skill, url).toEqual(platform);
      verdicts.push(platform);
    }
    for (const url of ALLOWED_URLS) {
      const { platform, skill } = await both(url);
      expect(skill, url).toEqual(platform);
      verdicts.push(platform);
    }
    for (const [url, table] of RESOLVED) {
      const { platform, skill } = await both(url, DENY, table);
      expect(skill, url).toEqual(platform);
      verdicts.push(platform);
    }
    // 前提：这批输入里放行与拒绝都有——上面的"相同"不是两边一起说 yes / 一起说 no 的空转
    expect(verdicts.filter(v => v.ok).length).toBeGreaterThanOrEqual(6);
    expect(verdicts.filter(v => !v.ok).length).toBeGreaterThanOrEqual(19);
  });

  it('放行名单（host:port 精确、只写 host 放行所有端口、对解析到内网的域名同样生效）两边行为相同', async () => {
    const cases: Array<[string, string[]]> = [
      ['http://localhost:11434/api/tags', ['localhost:11434']],
      ['http://localhost:3001/api/hooks/test', ['localhost:11434']],
      ['http://nas.local:5000/', ['NAS.local']],
      ['http://nas.local:8080/', ['NAS.local']],
      ['http://other.local/', ['NAS.local']],
      ['http://intranet.example/', ['intranet.example']],
      ['http://nowhere.test/', ['nowhere.test']],
    ];
    for (const [url, allowedHosts] of cases) {
      const { platform, skill } = await both(url, { allowPrivate: false, allowedHosts }, { 'intranet.example': ['10.1.1.1'] });
      expect(skill, `${url} 名单 ${allowedHosts.join(',')}`).toEqual(platform);
    }
    expect((await both('http://localhost:11434/api/tags', { allowPrivate: false, allowedHosts: ['localhost:11434'] })).skill.ok).toBe(true);
  });

  it('类别的叫法两边一致：平台回给模型的那句话里用的就是技能库里的这个叫法', () => {
    const categories: BlockedCategory[] = ['loopback', 'private', 'link-local', 'unspecified', 'local-name', 'intranet-name'];
    for (const category of categories) {
      expect(guard.CATEGORY_LABEL[category], category).toBeTruthy();
      expect(blockedMessage('some-host', category)).toContain(guard.CATEGORY_LABEL[category]);
    }
  });
});
