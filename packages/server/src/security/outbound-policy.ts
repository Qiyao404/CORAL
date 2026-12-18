import { isIP } from 'node:net';
import { getHttpFetchPolicy } from '../services/http-fetch-policy.js';
import { currentAddressResolver, setAddressResolver, type AddressResolver } from './address-resolver.js';

/**
 * 出站目的地检查（2026-12-17）：联网工具默认不访问本机 / 内网 / 链路本地 / 云元数据地址。
 *
 * 两个出口都走这里：内置的 http_fetch（含重定向的每一跳）、带 URL 入参的脚本技能（web-reader 等）。
 * 第二个出口必须管——那些技能自己发请求，模型把本机接口的地址当 URL 传进去，读得到不该读的东西。
 *
 * 判定顺序（任何一步命中即拒，除非在白名单里）：
 *   1. 主机名是字面量 IP → 直接分类（各种等价写法由 URL 解析器先归一）
 *   2. 主机名是本地名（localhost / *.local / *.internal / *.home.arpa）或单段名（内网习惯写法）
 *   3. 否则查域名解析：结果里只要有一条落在禁入网段就拒
 *
 * 边界（如实）：
 *   · 域名解析在"发请求之前"做，与真正的连接之间有一个很短的窗口（DNS 重绑定）；
 *     走代理时域名由代理解析，本地这一查只是尽力而为；解析失败不拦（请求自己会失败）。
 *     写自己的接口这件事不依赖这一层——由自我标记兜底。
 *   · 禁入网段只收"明确不该从模型可达的"：回环、私网、链路本地、未指定地址、运营商级 NAT。
 *     不收基准测试等保留网段——代理软件的 fake-ip 模式会把所有域名解析到 198.18.0.0/16。
 */

export type BlockedCategory = 'loopback' | 'private' | 'link-local' | 'unspecified' | 'local-name' | 'intranet-name';
export type AddressClass = BlockedCategory | 'public';
export type { ResolvedAddress, AddressResolver } from './address-resolver.js';

export interface HttpFetchPolicy {
  /** 总开关：true = 不做本机 / 内网检查 */
  allowPrivate: boolean;
  /** 白名单：`host` 或 `host:port`（host 不带端口 = 该主机所有端口） */
  allowedHosts: string[];
}

export const PRIVATE_ADDRESS_BLOCKED_CODE = 'PRIVATE_ADDRESS_BLOCKED';

export type DestinationVerdict =
  | { ok: true; host: string; port: number }
  | { ok: false; code: typeof PRIVATE_ADDRESS_BLOCKED_CODE; host: string; category: BlockedCategory };

// ─── IP 解析与分类 ─────────────────────────────────────────────────────────

function parseIPv4(s: string): number[] | null {
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(s)) return null;
  const parts = s.split('.').map(Number);
  return parts.some(n => n > 255) ? null : parts;
}

/** 解析成 16 字节；支持 `::`、末尾的 IPv4 写法（::ffff:127.0.0.1）、zone id（fe80::1%eth0） */
function parseIPv6(input: string): number[] | null {
  let s = input;
  const zone = s.indexOf('%');
  if (zone >= 0) s = s.slice(0, zone);
  if (!s.includes(':')) return null;
  const lastColon = s.lastIndexOf(':');
  const tailText = s.slice(lastColon + 1);
  if (tailText.includes('.')) {
    const v4 = parseIPv4(tailText);
    if (!v4) return null;
    s = `${s.slice(0, lastColon + 1)}${((v4[0] << 8) | v4[1]).toString(16)}:${((v4[2] << 8) | v4[3]).toString(16)}`;
  }
  const dbl = s.indexOf('::');
  let head: string[];
  let rest: string[];
  if (dbl >= 0) {
    if (s.indexOf('::', dbl + 1) >= 0) return null;
    head = s.slice(0, dbl).split(':').filter(Boolean);
    rest = s.slice(dbl + 2).split(':').filter(Boolean);
    if (head.length + rest.length > 7) return null;
  } else {
    head = s.split(':');
    rest = [];
    if (head.length !== 8) return null;
  }
  const groups = [...head, ...Array<string>(8 - head.length - rest.length).fill('0'), ...rest];
  const bytes: number[] = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    const v = parseInt(g, 16);
    bytes.push(v >> 8, v & 0xff);
  }
  return bytes;
}

function classifyIPv4(b: number[]): BlockedCategory | 'public' {
  const [a, b1] = b;
  if (a === 0) return 'unspecified';                                  // 0.0.0.0/8（0.0.0.0 在多数系统上就是本机）
  if (a === 127) return 'loopback';                                   // 127.0.0.0/8
  if (a === 10) return 'private';                                     // 10.0.0.0/8
  if (a === 172 && b1 >= 16 && b1 <= 31) return 'private';            // 172.16.0.0/12
  if (a === 192 && b1 === 168) return 'private';                      // 192.168.0.0/16
  if (a === 100 && b1 >= 64 && b1 <= 127) return 'private';           // 100.64.0.0/10 运营商级 NAT
  if (a === 169 && b1 === 254) return 'link-local';                   // 169.254.0.0/16（含云元数据 169.254.169.254）
  return 'public';
}

function classifyIPv6(b: number[]): BlockedCategory | 'public' {
  if (b.every(x => x === 0)) return 'unspecified';                    // ::
  if (b.slice(0, 15).every(x => x === 0) && b[15] === 1) return 'loopback';  // ::1
  const embeddedV4 = (offset: number) => classifyIPv4(b.slice(offset, offset + 4));
  const leadingZeros = (n: number) => b.slice(0, n).every(x => x === 0);
  if (leadingZeros(10) && b[10] === 0xff && b[11] === 0xff) return embeddedV4(12);  // ::ffff:a.b.c.d
  if (leadingZeros(12)) return embeddedV4(12);                       // ::a.b.c.d（已弃用的兼容写法）
  if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && b.slice(4, 12).every(x => x === 0)) return embeddedV4(12);  // NAT64
  if (b[0] === 0x20 && b[1] === 0x02) return embeddedV4(2);           // 2002::/16（6to4，中间嵌着 IPv4）
  if ((b[0] & 0xfe) === 0xfc) return 'private';                       // fc00::/7
  if (b[0] === 0xfe && (b[1] & 0xc0) === 0x80) return 'link-local';   // fe80::/10
  return 'public';
}

/** 字面量 IP 的分类；不是 IP 的字符串按 public 处理（主机名另有规则） */
export function classifyAddress(ip: string): AddressClass {
  const s = ip.trim().replace(/^\[|\]$/g, '');
  const v4 = parseIPv4(s);
  if (v4) return classifyIPv4(v4);
  const v6 = parseIPv6(s);
  if (v6) return classifyIPv6(v6);
  return 'public';
}

export function isBlockedAddress(ip: string): boolean {
  return classifyAddress(ip) !== 'public';
}

// ─── 主机名 ────────────────────────────────────────────────────────────────

const LOCAL_NAME_SUFFIXES: readonly string[] = ['.localhost', '.local', '.internal', '.home.arpa'];

/** URL 的 hostname → 规范主机名：小写、去末尾的点、IPv6 去方括号 */
export function canonicalHost(hostname: string): string {
  let h = hostname.trim().toLowerCase();
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
  return h.replace(/\.+$/, '');
}

/**
 * 只凭主机名本身能判定的禁入类别；判不出（公网域名 / 公网 IP）返回 null。
 * 字面量 IP 在这里就定了，不需要查域名解析。
 */
export function classifyHostName(hostname: string): BlockedCategory | null {
  const host = canonicalHost(hostname);
  if (!host) return 'unspecified';
  if (isIP(host) !== 0) {
    const cls = classifyAddress(host);
    return cls === 'public' ? null : cls;
  }
  if (host === 'localhost' || LOCAL_NAME_SUFFIXES.some(suffix => host.endsWith(suffix))) return 'local-name';
  if (!host.includes('.')) return 'intranet-name';
  return null;
}

/** 测试用：换掉域名解析（见 address-resolver.ts）。单测启动文件会统一换成一个"都解析到公网"的桩。 */
export const setAddressResolverForTests = setAddressResolver;

// ─── 判定 ─────────────────────────────────────────────────────────────────

/** 解析一条白名单条目（`host` / `host:port` / `[v6]:port`）；不合法返回 null */
export function parseHostPortEntry(entry: string): { host: string; port: number | null } | null {
  let text = entry.trim().toLowerCase();
  if (!text || /[\s/*?#@]/.test(text)) return null;
  let host: string;
  let portText: string | null = null;
  if (text.startsWith('[')) {
    const end = text.indexOf(']');
    if (end < 0) return null;
    host = text.slice(1, end);
    const after = text.slice(end + 1);
    if (after === '') portText = null;
    else if (after.startsWith(':')) portText = after.slice(1);
    else return null;
  } else {
    const idx = text.lastIndexOf(':');
    if (idx < 0) { host = text; }
    else if (text.indexOf(':') === idx) { host = text.slice(0, idx); portText = text.slice(idx + 1); }
    else { host = text; }   // 不带方括号的 IPv6：整段当主机名
  }
  host = canonicalHost(host);
  if (!host) return null;
  let port: number | null = null;
  if (portText !== null) {
    if (!/^\d{1,5}$/.test(portText)) return null;
    port = Number(portText);
    if (port < 1 || port > 65535) return null;
  }
  return { host, port };
}

function isAllowListed(host: string, port: number, entries: readonly string[]): boolean {
  return entries.some(entry => {
    const parsed = parseHostPortEntry(entry);
    return parsed !== null && parsed.host === host && (parsed.port === null || parsed.port === port);
  });
}

/**
 * 检查一个目的地。`resolve` 缺省用当前的解析器（系统解析，或测试注入的那个）。
 * 只做判定，不发请求。
 */
export async function checkDestination(
  url: URL,
  policy: HttpFetchPolicy,
  resolve: AddressResolver = currentAddressResolver(),
): Promise<DestinationVerdict> {
  const host = canonicalHost(url.hostname);
  const port = url.port === '' ? (url.protocol === 'https:' ? 443 : 80) : Number(url.port);
  if (policy.allowPrivate) return { ok: true, host, port };

  const blocked = (category: BlockedCategory): DestinationVerdict => ({ ok: false, code: PRIVATE_ADDRESS_BLOCKED_CODE, host, category });
  const allowListed = () => isAllowListed(host, port, policy.allowedHosts);

  const byName = classifyHostName(host);
  if (byName) return allowListed() ? { ok: true, host, port } : blocked(byName);

  if (isIP(host) === 0) {
    let addresses;
    try {
      addresses = await resolve(host);
    } catch {
      return { ok: true, host, port };   // 查不到不等于违规：请求自己会失败；走代理时本地解析本来就可能不可用
    }
    for (const item of addresses ?? []) {
      const cls = classifyAddress(item.address);
      if (cls !== 'public') return allowListed() ? { ok: true, host, port } : blocked(cls);
    }
  }
  return { ok: true, host, port };
}

/** 按当前用户策略检查（设置页可改）。调用方只需要看 ok 与 code。 */
export async function guardDestination(url: URL | string): Promise<DestinationVerdict> {
  return checkDestination(typeof url === 'string' ? new URL(url) : url, getHttpFetchPolicy());
}

const CATEGORY_LABEL: Record<BlockedCategory, string> = {
  'loopback': '本机',
  'private': '内网',
  'link-local': '链路本地（含云元数据地址）',
  'unspecified': '未指定地址',
  'local-name': '本机或内网的主机名',
  'intranet-name': '内网的主机名',
};

/** 被拒时回给模型的话：说清是哪一类、为什么、以及该怎么办（各出口共用一种说法） */
export function blockedMessage(host: string, category: BlockedCategory): string {
  return `目标地址属于${CATEGORY_LABEL[category] ?? category}（${host}），联网工具默认不访问——` +
    `防止网页里的内容指使模型去读本机或内网的服务。` +
    `如果这是用户确实需要访问的本地服务，请让用户在「设置 → 联网访问」里加白名单或打开总开关。`;
}

/** 从入参的一层字段里找出 http(s) 网址（字符串字段、字符串数组）；嵌套对象不翻 */
export function extractHttpUrls(input: unknown): URL[] {
  const out: URL[] = [];
  if (!input || typeof input !== 'object') return out;
  for (const value of Object.values(input as Record<string, unknown>)) {
    for (const item of Array.isArray(value) ? value : [value]) {
      if (typeof item !== 'string') continue;
      const text = item.trim();
      if (!/^https?:\/\//i.test(text)) continue;
      try { out.push(new URL(text)); } catch { /* 不是合法网址：脚本自己也用不了 */ }
    }
  }
  return out;
}
