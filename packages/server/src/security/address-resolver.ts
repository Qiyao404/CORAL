import * as dns from 'node:dns/promises';

/**
 * 出站检查用的域名解析器（2026-12-17）。单独成一个小模块，**不依赖平台配置**：
 * 单测的统一前置文件（test-setup.ts）要 import 它——而 config 是在 import 时读环境变量的，
 * 测试都是"先设环境变量、再动态 import 业务模块"；前置文件要是把 config 先加载了，
 * 测试设的环境变量就不生效，文件会被写到默认数据目录里（这一轮实际踩到过）。
 */

export interface ResolvedAddress { address: string; family: 4 | 6 }
export type AddressResolver = (hostname: string) => Promise<ResolvedAddress[]>;

const DNS_CACHE_TTL_MS = 30_000;
const dnsCache = new Map<string, { addresses: ResolvedAddress[]; expires: number }>();

/** 系统解析（与连接时用的一致：走操作系统的解析器），带 30 秒缓存 */
const systemResolver: AddressResolver = async host => {
  const hit = dnsCache.get(host);
  if (hit && hit.expires > Date.now()) return hit.addresses;
  const rows = await dns.lookup(host, { all: true, verbatim: true });
  const addresses = rows.map(r => ({ address: r.address, family: r.family === 6 ? 6 as const : 4 as const }));
  dnsCache.set(host, { addresses, expires: Date.now() + DNS_CACHE_TTL_MS });
  return addresses;
};

let injectedResolver: AddressResolver | null = null;

/** 测试用：换掉域名解析（传 null 恢复系统解析）。换的时候清掉缓存。 */
export function setAddressResolver(resolver: AddressResolver | null): void {
  injectedResolver = resolver;
  dnsCache.clear();
}

/** 当前生效的解析器：测试注入的那个，否则是系统解析 */
export function currentAddressResolver(): AddressResolver {
  return injectedResolver ?? systemResolver;
}
