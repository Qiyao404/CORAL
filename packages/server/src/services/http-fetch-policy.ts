import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { platformConfig } from './config.js';
import { parseHostPortEntry, type HttpFetchPolicy } from '../security/outbound-policy.js';

/**
 * 联网访问策略（2026-12-17）—— 设置页「联网访问」的数据源，落盘 data/http-fetch-policy.json。
 *
 *   allowPrivate  总开关：true = 联网工具可以访问本机 / 内网地址（默认 false）
 *   allowedHosts  白名单：`host` 或 `host:port`；host 不带端口 = 该主机的所有端口
 *
 * 为什么要留口子：评测题里出现过指向本机端口的地址，用户偶尔也会让智能体访问本地的服务
 * （本地模型、本地搜索实例）——默认挡住，需要时明确放开，而不是一刀切。
 *
 * 生效方式：设置页保存后立即生效；直接改文件也一样——每次用到时看一眼文件的修改时间和大小，
 * 变了就重读（所以另一个进程改了文件也跟得上；代价是每次出站检查多一次 stat，可以忽略）。
 */

export const HTTP_FETCH_POLICY_FILE = 'http-fetch-policy.json';
export const DEFAULT_HTTP_FETCH_POLICY: Readonly<HttpFetchPolicy> = { allowPrivate: false, allowedHosts: [] };

/** 白名单条目规范化：去空白、转小写、IPv6 统一带方括号；不合法返回 null */
export function normalizeAllowedHost(entry: string): string | null {
  const text = String(entry ?? '').trim();
  if (!text) return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) return null;   // 带协议写法的不收
  const parsed = parseHostPortEntry(text);
  if (!parsed) return null;
  const host = parsed.host.includes(':') ? `[${parsed.host}]` : parsed.host;
  return parsed.port === null ? host : `${host}:${parsed.port}`;
}

/** 一批白名单条目 → 规范化、去重、丢掉不合法的（只认字符串） */
function normalizeHostList(list: readonly unknown[]): string[] {
  const ok: string[] = [];
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const normalized = normalizeAllowedHost(item);
    if (normalized) ok.push(normalized);
  }
  return [...new Set(ok)];
}

function readPolicyFile(file: string): HttpFetchPolicy {
  try {
    if (!existsSync(file)) return { allowPrivate: false, allowedHosts: [] };
    const parsed = JSON.parse(readFileSync(file, 'utf-8')) as { allowPrivate?: unknown; allowedHosts?: unknown } | null;
    return {
      allowPrivate: parsed?.allowPrivate === true,
      allowedHosts: Array.isArray(parsed?.allowedHosts) ? normalizeHostList(parsed.allowedHosts) : [],
    };
  } catch {
    return { allowPrivate: false, allowedHosts: [] };   // 文件损坏：回到最严的默认值，不猜
  }
}

const defaultPolicyFile = () => join(dirname(resolve(platformConfig.databasePath)), HTTP_FETCH_POLICY_FILE);

/** 文件的"签名"：修改时间 + 大小。文件不存在或读不到时为空串 */
function fileStamp(file: string): string {
  try {
    const st = statSync(file);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return '';
  }
}

/** 进程内的当前策略 + 读它时文件的签名；签名变了（设置页保存、别的进程改了文件）就重读 */
let memoryPolicy: HttpFetchPolicy | null = null;
let memoryPolicyStamp: string | null = null;

export class HttpFetchPolicyService {
  private readonly file: string;

  constructor(baseDir?: string) {
    this.file = baseDir ? join(resolve(baseDir), HTTP_FETCH_POLICY_FILE) : defaultPolicyFile();
  }

  get path(): string { return this.file; }

  get(): HttpFetchPolicy {
    return readPolicyFile(this.file);
  }

  /** 只改传入的字段；白名单条目规范化、去重，不合法的丢弃 */
  set(patch: Partial<HttpFetchPolicy>): HttpFetchPolicy {
    const current = this.get();
    const next: HttpFetchPolicy = {
      allowPrivate: typeof patch.allowPrivate === 'boolean' ? patch.allowPrivate : current.allowPrivate,
      allowedHosts: Array.isArray(patch.allowedHosts) ? normalizeHostList(patch.allowedHosts) : current.allowedHosts,
    };
    mkdirSync(dirname(this.file), { recursive: true });
    const tmpFile = `${this.file}.${process.pid}.tmp`;
    writeFileSync(tmpFile, JSON.stringify(next, null, 2), 'utf-8');
    renameSync(tmpFile, this.file);
    if (this.file === defaultPolicyFile()) memoryPolicyStamp = null;   // 下次读取时按新文件重读
    return next;
  }
}

/** 出站检查用的当前策略：文件没变就用进程内的这一份，变了就重读 */
export function getHttpFetchPolicy(): HttpFetchPolicy {
  const stamp = fileStamp(defaultPolicyFile());
  if (!memoryPolicy || stamp !== memoryPolicyStamp) {
    memoryPolicy = new HttpFetchPolicyService().get();
    memoryPolicyStamp = stamp;
  }
  return memoryPolicy;
}

/** 测试用：直接给一份策略；传 null 清掉缓存（下一次重新从文件读） */
export function setHttpFetchPolicyForTests(policy: HttpFetchPolicy | null): void {
  memoryPolicy = policy ? { ...policy, allowedHosts: [...policy.allowedHosts] } : null;
  memoryPolicyStamp = policy ? fileStamp(defaultPolicyFile()) : null;
}
