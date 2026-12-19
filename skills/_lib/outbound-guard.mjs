/**
 * 出站目的地检查（技能脚本版，零依赖）。
 *
 * 给"网址不是来自入参"的技能脚本用。web-search 抓搜索结果页时，网址来自搜索引擎——
 * 外人能把一条指向本机接口的链接送进搜索结果；技能执行器那一道"入参网址检查"看不到它，
 * 所以脚本在发请求之前自己查一遍。
 *
 * 规则与平台那份（packages/server/src/security/outbound-policy.ts）同款，判定顺序（任何一步命中即拒，除非在放行名单里）：
 *   1. 主机名是字面量 IP → 直接分类（各种等价写法由 URL 解析器先归一）
 *   2. 主机名是本地名（localhost / *.local / *.internal / *.home.arpa）或单段名（内网习惯写法）
 *   3. 否则查域名解析：结果里只要有一条落在禁入网段就拒
 * 两份实现由 security/__tests__/outbound-policy.test.ts 的对照用例盯着——改一边，另一边要跟着改。
 *
 * 边界（与平台那份相同，如实）：
 *   · 域名解析在"发请求之前"做，与真正的连接之间有一个很短的窗口；
 *   · 解析失败不拦（查不到不等于违规——请求自己会失败）；
 *   · 禁入网段只收"明确不该从模型可达的"：回环、私网、链路本地、未指定地址、运营商级 NAT。
 */
import { isIP } from 'node:net';
import { lookup } from 'node:dns/promises';

export const CATEGORY_LABEL = {
  loopback: '本机',
  private: '内网',
  'link-local': '链路本地（含云元数据地址）',
  unspecified: '未指定地址',
  'local-name': '本机或内网的主机名',
  'intranet-name': '内网的主机名',
};

// ─── IP 解析与分类 ─────────────────────────────────────────────────────────

function parseIPv4(s) {
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(s)) return null;
  const parts = s.split('.').map(Number);
  return parts.some(n => n > 255) ? null : parts;
}

/** 解析成 16 字节；支持 `::`、末尾的 IPv4 写法（::ffff:127.0.0.1）、zone id（fe80::1%eth0） */
function parseIPv6(input) {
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
  let head;
  let rest;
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
  const groups = [...head, ...Array(8 - head.length - rest.length).fill('0'), ...rest];
  const bytes = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    const v = parseInt(g, 16);
    bytes.push(v >> 8, v & 0xff);
  }
  return bytes;
}

function classifyIPv4(b) {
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

function classifyIPv6(b) {
  if (b.every(x => x === 0)) return 'unspecified';                    // ::
  if (b.slice(0, 15).every(x => x === 0) && b[15] === 1) return 'loopback';  // ::1
  const embeddedV4 = offset => classifyIPv4(b.slice(offset, offset + 4));
  const leadingZeros = n => b.slice(0, n).every(x => x === 0);
  if (leadingZeros(10) && b[10] === 0xff && b[11] === 0xff) return embeddedV4(12);  // ::ffff:a.b.c.d
  if (leadingZeros(12)) return embeddedV4(12);                       // ::a.b.c.d（已弃用的兼容写法）
  if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && b.slice(4, 12).every(x => x === 0)) return embeddedV4(12);  // NAT64
  if (b[0] === 0x20 && b[1] === 0x02) return embeddedV4(2);           // 2002::/16（6to4，中间嵌着 IPv4）
  if ((b[0] & 0xfe) === 0xfc) return 'private';                       // fc00::/7
  if (b[0] === 0xfe && (b[1] & 0xc0) === 0x80) return 'link-local';   // fe80::/10
  return 'public';
}

/** 字面量 IP 的分类；不是 IP 的字符串按 public 处理（主机名另有规则） */
export function classifyAddress(ip) {
  const s = ip.trim().replace(/^\[|\]$/g, '');
  const v4 = parseIPv4(s);
  if (v4) return classifyIPv4(v4);
  const v6 = parseIPv6(s);
  if (v6) return classifyIPv6(v6);
  return 'public';
}

// ─── 主机名 ────────────────────────────────────────────────────────────────

const LOCAL_NAME_SUFFIXES = ['.localhost', '.local', '.internal', '.home.arpa'];

/** URL 的 hostname → 规范主机名：小写、去末尾的点、IPv6 去方括号 */
export function canonicalHost(hostname) {
  let h = hostname.trim().toLowerCase();
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
  return h.replace(/\.+$/, '');
}

/**
 * 只凭主机名本身能判定的禁入类别；判不出（公网域名 / 公网 IP）返回 null。
 * 字面量 IP 在这里就定了，不需要查域名解析。
 */
export function classifyHostName(hostname) {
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

/** 解析一条放行名单条目（`host` / `host:port` / `[v6]:port`）；不合法返回 null */
export function parseHostPortEntry(entry) {
  if (typeof entry !== 'string') return null;
  const text = entry.trim().toLowerCase();
  if (!text || /[\s/*?#@]/.test(text)) return null;
  let host;
  let portText = null;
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
    if (idx < 0) host = text;
    else if (text.indexOf(':') === idx) { host = text.slice(0, idx); portText = text.slice(idx + 1); }
    else host = text;   // 不带方括号的 IPv6：整段当主机名
  }
  host = canonicalHost(host);
  if (!host) return null;
  let port = null;
  if (portText !== null) {
    if (!/^\d{1,5}$/.test(portText)) return null;
    port = Number(portText);
    if (port < 1 || port > 65535) return null;
  }
  return { host, port };
}

// ─── 判定 ─────────────────────────────────────────────────────────────────

const systemResolve = hostname => lookup(hostname, { all: true });

/**
 * 检查一个目的地。只做判定，不发请求。
 *   url         网址（字符串或 URL 对象）
 *   allowedHosts 放行名单：`host` 或 `host:port`（host 不带端口 = 该主机所有端口）
 *   resolve     域名解析（测试注入；缺省用系统解析）
 */
export async function checkDestination(url, { allowedHosts = [], resolve = systemResolve } = {}) {
  const u = typeof url === 'string' ? new URL(url) : url;
  const host = canonicalHost(u.hostname);
  const port = u.port === '' ? (u.protocol === 'https:' ? 443 : 80) : Number(u.port);
  const blocked = category => ({ ok: false, host, category });
  const allowListed = () => allowedHosts.some(entry => {
    const parsed = parseHostPortEntry(entry);
    return parsed !== null && parsed.host === host && (parsed.port === null || parsed.port === port);
  });

  const byName = classifyHostName(host);
  if (byName) return allowListed() ? { ok: true, host, port } : blocked(byName);

  if (isIP(host) === 0) {
    let addresses;
    try {
      addresses = await resolve(host);
    } catch {
      return { ok: true, host, port };   // 查不到不等于违规：请求自己会失败
    }
    for (const item of addresses ?? []) {
      const cls = classifyAddress(item.address);
      if (cls !== 'public') return allowListed() ? { ok: true, host, port } : blocked(cls);
    }
  }
  return { ok: true, host, port };
}
