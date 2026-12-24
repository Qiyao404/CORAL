/**
 * M0-4：Provider 层错误分类学与重试策略（M1 providers 层的第一块砖）。
 *
 * 分类规则（修复 A5 前半 —「errorResult 恒 retryable:true」）：
 *  · abort     — 用户取消/超时中止，永不重试（定性由上层区分）
 *  · transient — 网络抖动 / 429 限流 / 408 / 5xx 服务端错误 → 可重试
 *  · permanent — 4xx 参数/鉴权/配额类、确定性错误 → 不可重试
 *  · 未知错误保守按 permanent 处理（避免对确定性错误空转）
 * 限流（429）另有"读服务端说的何时恢复"的只读观测（2026-12-23，见 rate-limit.ts）：不改节奏，只记事件与日志
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { describeRateLimit, parseRateLimit, type RateLimitEvent } from './rate-limit.js';

export type ProviderErrorKind = 'transient' | 'permanent' | 'abort';

export interface RetryPolicy {
  /** 重试次数（不含首次尝试） */
  maxRetries: number;
  baseDelayMs: number;
  maxDelayMs: number;
}

/** 429 从配额判定中分离（A3 的一部分）：限流是瞬时的，配额是持久性的 */
const TRANSIENT_STATUS: ReadonlySet<number> = new Set([408, 429]);

const NETWORK_HINT =
  /connection|timeout|econn|etimedout|enotfound|eai_again|econnreset|econnrefused|ehostunreach|enetunreach|socket hang up|fetch failed|network error/i;

export function classifyProviderError(err: any, signal?: AbortSignal): ProviderErrorKind {
  // 取消最先判定
  if (signal?.aborted || err?.name === 'AbortError' || err?.constructor?.name === 'APIUserAbortError') {
    return 'abort';
  }

  const status = typeof err?.status === 'number' ? err.status : undefined;
  if (status !== undefined) {
    if (TRANSIENT_STATUS.has(status)) return 'transient';
    if (status >= 500) return 'transient';
    if (status >= 400) return 'permanent'; // 401/402/403/404/422 ...
  }

  // openai SDK 的 APIConnectionError / APIConnectionTimeoutError 及 Node 网络错误码
  const nameAndMsg = `${err?.constructor?.name || ''} ${err?.name || ''} ${err?.message || ''}`;
  if (NETWORK_HINT.test(nameAndMsg)) return 'transient';

  return 'permanent';
}

/** 指数退避 + 抖动：第 attemptNo 次重试（0 起）延迟为计算值的 50%~100% */
export function jitterDelayMs(attemptNo: number, policy: RetryPolicy): number {
  const exp = Math.min(policy.maxDelayMs, policy.baseDelayMs * Math.pow(2, attemptNo));
  return Math.round(exp * (0.5 + Math.random() * 0.5));
}

export interface WithRetryOptions {
  /** 默认全部可重试；传入分类器实现「abort/permanent 立即抛出」 */
  isRetryable?: (err: unknown) => boolean;
  onRetry?: (attempt: number, delayMs: number, err: unknown) => void;
  /** 审查 P3：退避可被取消打断（取消后不再干等最长 8s） */
  signal?: AbortSignal;
  /** 因限流（429）而重试时的通知（2026-12-23）。不传时退回"本次调用的观察者"（见 withRateLimitObserver） */
  onRateLimit?: (info: RateLimitEvent) => void;
}

const rateLimitObservers = new AsyncLocalStorage<(info: RateLimitEvent) => void>();

/**
 * 给一段调用挂上限流观察者：这段调用里凡是因 429 而重试，都会通知它。
 * 按调用隔离——并发的任务各挂各的，互不串线；provider 的函数签名不用为它加参数。
 */
export function withRateLimitObserver<T>(observer: (info: RateLimitEvent) => void, fn: () => Promise<T>): Promise<T> {
  return rateLimitObservers.run(observer, fn);
}

/**
 * 交给模型 SDK 的 fetch 外面再包一层（2026-12-23，真机核对发现）：SDK 默认自己先重试 2 次（照服务端的 retry-after 等），
 * 这期间的 429 不会抛到重试层——只有 fetch 层看得见。每拿到一个 429 响应就通知观察者（by: 'sdk'）并打一行日志；
 * 响应原样交还给 SDK，重试节奏一点不动。恢复时间从真正的响应头里读，比事后从错误对象里读可靠。
 */
export function withRateLimitObservation(fetchImpl?: typeof fetch): typeof fetch {
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    // 不指定就用此刻的全局 fetch（而不是构造时抓住的那一个）：测试和网络层的替换都发生在构造之后
    const res = await (fetchImpl ?? globalThis.fetch)(input, init);
    if (res.status === 429) noteRateLimitResponse(res);
    return res;
  };
}

/** 一个 429 响应：读响应头里的"何时恢复"，通知当前调用的限流观察者。自己不抛异常——观测不能影响请求 */
export function noteRateLimitResponse(res: Response): void {
  try {
    const limited = parseRateLimit({ status: 429, headers: res.headers });
    if (!limited) return;
    const info: RateLimitEvent = { ...limited, by: 'sdk', error: '[HTTP 429]' };
    console.warn(`[LLM] ${describeRateLimit(info)}`);
    rateLimitObservers.getStore()?.(info);
  } catch {
    /* 响应头读不了就不记 */
  }
}

/**
 * 带分类的通用重试执行器：
 *  · 可重试错误 → 退避（含抖动）后重试，最多 policy.maxRetries 次
 *  · 不可重试 / 重试耗尽 → 抛出最后一个错误
 * 重试节奏不看服务端说的恢复时间（只读出来记下）：要不要照着等，先攒数据再定。
 * 这一层看到的 429 都是模型 SDK 已经自己重试过、放弃了的（SDK 内部那几次在 fetch 层记，见 withRateLimitObservation）。
 */
export async function withRetry<T>(
  fn: (attempt: number) => Promise<T>,
  policy: RetryPolicy,
  opts: WithRetryOptions = {}
): Promise<T> {
  const isRetryable = opts.isRetryable ?? (() => true);

  let lastErr: unknown;
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      lastErr = err;
      if (attempt >= policy.maxRetries || !isRetryable(err)) {
        throw lastErr;
      }
      const delay = jitterDelayMs(attempt, policy);
      // 限流：把服务端说的"何时恢复"读出来，通知任务（记事件）、打一行日志。读不出来就不带，不猜
      const limited = parseRateLimit(err);
      if (limited) {
        const info: RateLimitEvent = { ...limited, by: 'runtime', attempt: attempt + 1, delayMs: delay, error: describeError(err) };
        console.warn(`[LLM] ${describeRateLimit(info)}：${info.error}`);
        (opts.onRateLimit ?? rateLimitObservers.getStore())?.(info);
      }
      opts.onRetry?.(attempt + 1, delay, err);
      if (opts.signal?.aborted) throw asAbortIfPossible(lastErr);
      await new Promise(r => {
        const t = setTimeout(r, delay);
        opts.signal?.addEventListener('abort', () => { clearTimeout(t); r(void 0); }, { once: true });
      });
      if (opts.signal?.aborted) throw asAbortIfPossible(lastErr);
    }
  }
}

/** 取消打断重试时抛 AbortError（保持与 fn 内抛出同语义） */
function asAbortIfPossible(err: unknown): never {
  const e = new Error('aborted') as Error & { name: string };
  e.name = 'AbortError';
  throw e;
}

export function describeError(err: unknown): string {
  const e = err as any;
  if (e?.status) return `[HTTP ${e.status}] ${e?.message || ''}`.trim();
  return e?.message || String(err);
}
