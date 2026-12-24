/**
 * 限流（HTTP 429）的"何时恢复"（2026-12-23）
 *
 * 以前：429 一律当瞬时错误，按自己的退避节奏重试（最长 8 秒），不看服务端说的恢复时间——
 * 服务端明明说了"20 秒后再来"，这里 2 秒后就再撞一次；日志里只有一行"[HTTP 429]"，看不出是在等还是在空转。
 *
 * 现在只读、只记，不改重试节奏。重试其实是两层，两层都记：
 *  · 模型 SDK 自己那一层（默认先重试 2 次，照服务端的 retry-after 等）——只有 fetch 层看得见每一次 429 响应，
 *    所以交给 SDK 的 fetch 外面包一层（retry.ts 的 withRateLimitObservation），每拿到一个 429 就通知（by: 'sdk'）；
 *  · 平台的重试层（SDK 放弃之后才轮到它，按自己的退避再试）——每次因 429 重试通知一次（by: 'runtime'，带第几次、等多久）。
 * 通知进任务事件（loop.rate_limited）；重试耗尽、任务失败时错误信息后面补一句"约多久恢复"（services/llm-client.ts）。
 * 要不要照着服务端的时间等（而不是按自己的节奏撞），是另一个决定——先有数据再定。
 *
 * 读的来源，按可靠程度排：
 *  1. 响应头 retry-after-ms（毫秒；SDK 也先看它）、retry-after（秒数或 HTTP 日期）；
 *  2. 响应头 x-ratelimit-reset-requests / -tokens / x-ratelimit-reset（Unix 秒）；几个窗口都有时取最晚的；
 *  3. 错误正文里的"try again in 22s""retry after 1.3 seconds"这类说法。
 * 都读不出来就如实记"没有说明"，不猜一个数。
 */

export type RateLimitSource = 'retry-after' | 'reset-header' | 'message' | 'none';

export interface RateLimitInfo {
  /** 服务端说的"多久之后恢复"；读不出来不带 */
  retryAfterMs?: number;
  /** 恢复的时刻（ISO）；只有来源是绝对时间（reset 响应头）时才带 */
  resetsAt?: string;
  source: RateLimitSource;
}

/**
 * 一次限流通知。两种来源：
 *  · by: 'sdk'     —— 模型 SDK 内部重试时的一个 429 响应（fetch 层看到的）。SDK 那一层不知道是第几次、会等多久，不带这两个数；
 *  · by: 'runtime' —— 平台的重试层决定重试（SDK 已经放弃了）。
 */
export type RateLimitEvent = RateLimitInfo & { error: string } & (
  | { by: 'sdk'; attempt?: undefined; delayMs?: undefined }
  | { by: 'runtime'; attempt: number; delayMs: number }
);

export function isRateLimitError(err: unknown): boolean {
  return (err as { status?: unknown } | null)?.status === 429;
}

function header(err: unknown, name: string): string | undefined {
  const h = (err as { headers?: unknown } | null)?.headers;
  if (!h || typeof h !== 'object') return undefined;
  const headers = h as Record<string, unknown> & { get?: (k: string) => string | null };
  if (typeof headers.get === 'function') {
    const v = headers.get(name);
    return v === null || v === undefined ? undefined : String(v);
  }
  const key = Object.keys(headers).find(k => k.toLowerCase() === name);
  const v = key ? headers[key] : undefined;
  return v === undefined || v === null ? undefined : String(v);
}

/** 一段时长："20"（秒）、"1.5"（秒）、"22s"、"800ms"、"3 minutes" */
function durationMs(raw: string | undefined, unitHint: 'seconds' | 'suffix'): number | undefined {
  if (!raw) return undefined;
  const t = raw.trim();
  const m = /^(\d+(?:\.\d+)?)\s*(ms|s|seconds?|minutes?|min)?$/i.exec(t);
  if (!m) return undefined;
  const n = Number(m[1]);
  if (!Number.isFinite(n)) return undefined;
  const unit = (m[2] ?? '').toLowerCase();
  const scale = unit === 'ms' ? 1
    : unit === 'minutes' || unit === 'minute' || unit === 'min' ? 60_000
    : unit === '' && unitHint === 'seconds' ? 1000
    : unit === '' ? undefined
    : 1000;                                     // s / second / seconds
  return scale === undefined ? undefined : Math.round(n * scale);
}

/** retry-after 的值：秒数，或 HTTP 日期 */
function retryAfterMsFrom(raw: string | undefined, now: number): number | undefined {
  if (!raw) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(raw.trim())) return Math.round(Number(raw.trim()) * 1000);
  const at = Date.parse(raw.trim());
  return Number.isFinite(at) ? Math.max(0, at - now) : undefined;
}

const RESET_HEADERS = ['x-ratelimit-reset-requests', 'x-ratelimit-reset-tokens', 'x-ratelimit-reset'];
const MESSAGE_PATTERNS = [
  /try again in (\d+(?:\.\d+)?)\s*(ms|s|seconds?|minutes?)/i,
  /retry after (\d+(?:\.\d+)?)\s*(ms|s|seconds?|minutes?)/i,
  /retry in (\d+(?:\.\d+)?)\s*(ms|s|seconds?|minutes?)/i,
];

/**
 * 从一个 429 错误里读"何时恢复"。不是 429 → null；是 429 但什么都读不出来 → { source: 'none' }。
 * 不抛异常：读恢复时间是锦上添花，不能因为它把本来要往上抛的错误弄丢。
 */
export function parseRateLimit(err: unknown, now = Date.now()): RateLimitInfo | null {
  if (!isRateLimitError(err)) return null;
  try {
    // retry-after-ms（毫秒）先看：SDK 也先看它，两边对服务端的说法保持一致
    const msHeader = header(err, 'retry-after-ms');
    if (msHeader !== undefined && /^\d+(?:\.\d+)?$/.test(msHeader.trim())) {
      return { retryAfterMs: Math.round(Number(msHeader.trim())), source: 'retry-after' };
    }
    const fromHeader = retryAfterMsFrom(header(err, 'retry-after'), now);
    if (fromHeader !== undefined) return { retryAfterMs: fromHeader, source: 'retry-after' };

    let latest: { retryAfterMs: number; resetsAt: string } | undefined;
    for (const name of RESET_HEADERS) {
      const at = durationMs(header(err, name), 'seconds');     // Unix 秒 → 绝对时刻（毫秒）
      if (at === undefined) continue;
      const wait = Math.max(0, at - now);                       // 已经过去（时钟偏差）→ 当成立刻恢复
      if (!latest || wait > latest.retryAfterMs) latest = { retryAfterMs: wait, resetsAt: new Date(at).toISOString() };
    }
    if (latest) return { ...latest, source: 'reset-header' };

    const message = String((err as { message?: unknown } | null)?.message ?? '');
    for (const re of MESSAGE_PATTERNS) {
      const m = re.exec(message);
      const ms = m ? durationMs(`${m[1]}${m[2]}`, 'suffix') : undefined;
      if (ms !== undefined) return { retryAfterMs: ms, source: 'message' };
    }
    return { source: 'none' };
  } catch {
    return { source: 'none' };
  }
}

function human(ms: number): string {
  if (ms < 1000) return `${ms} 毫秒`;
  if (ms < 60_000) return `约 ${Math.round(ms / 1000)} 秒`;
  return `约 ${Math.round(ms / 60_000)} 分钟`;
}

/** "在…后"：后面跟"约…"时不空格，跟具体数字时空一格 */
const after = (ms: number) => `在${human(ms).startsWith('约') ? '' : ' '}${human(ms)}后`;

/** 事件与日志里给人看的一句：服务端说多久恢复（或明说没说）；平台重试层的再带第几次、实际多久后再发 */
export function describeRateLimit(info: RateLimitEvent): string {
  const when = info.retryAfterMs !== undefined ? `服务端说${human(info.retryAfterMs)}后恢复` : '服务端没有说明何时恢复';
  if (info.by === 'sdk') {
    return `模型服务限流（HTTP 429）：${when}；模型 SDK 正在${info.retryAfterMs !== undefined ? '按服务端给的时间' : ''}自己重试`;
  }
  return `模型服务限流（HTTP 429）：${when}；第 ${info.attempt} 次重试${after(info.delayMs)}发出`;
}

/** 重试耗尽、任务失败时补在错误信息后面的一句 */
export function recoveryHint(info: RateLimitInfo | null): string {
  if (info?.retryAfterMs !== undefined) return `（模型服务限流：${human(info.retryAfterMs)}后恢复）`;
  return '（模型服务限流：服务端没有说明何时恢复）';
}
