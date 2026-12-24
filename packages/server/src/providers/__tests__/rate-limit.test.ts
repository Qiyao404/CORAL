import { describe, it, expect, afterAll } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { parseRateLimit, describeRateLimit, recoveryHint } from '../rate-limit.js';
import { withRetry, withRateLimitObserver, withRateLimitObservation, type RetryPolicy } from '../retry.js';
import { OpenAICompatProvider } from '../openai-compat.js';
import { AnthropicProvider } from '../anthropic.js';

/**
 * 限流（429）的"何时恢复"（2026-12-23）。
 * 以前 429 一律当瞬时错误按自己的节奏重试，服务端明明说了"20 秒后再来"也不看——
 * 任务卡着、日志里只有一行"[HTTP 429]"，用户不知道是在等还是在死循环。
 * 这里只读、只记：读出来的时间进事件和日志；重试节奏不变（要不要照着服务端的时间等，是另一个决定）。
 */

const NOW = Date.parse('2026-12-23T10:00:00.000Z');

function rateLimited(extra: Record<string, unknown> = {}): Error & { status: number } {
  const e = new Error('rate limited') as Error & { status: number } & Record<string, unknown>;
  e.status = 429;
  Object.assign(e, extra);
  return e;
}

describe('读服务端说的"何时恢复"', () => {
  it('响应头 retry-after：秒数 / HTTP 日期；大小写不拘；普通对象与 Headers 实例都认', () => {
    expect(parseRateLimit(rateLimited({ headers: { 'retry-after': '20' } }), NOW)).toEqual({ retryAfterMs: 20_000, source: 'retry-after' });
    expect(parseRateLimit(rateLimited({ headers: { 'Retry-After': '1.5' } }), NOW)).toEqual({ retryAfterMs: 1500, source: 'retry-after' });
    expect(parseRateLimit(rateLimited({ headers: { 'retry-after': 'Wed, 23 Dec 2026 10:00:30 GMT' } }), NOW)).toEqual({ retryAfterMs: 30_000, source: 'retry-after' });
    const asHeaders = new Headers({ 'retry-after': '7' });
    expect(parseRateLimit(rateLimited({ headers: asHeaders }), NOW)).toEqual({ retryAfterMs: 7000, source: 'retry-after' });
    // 日期已经过了（时钟偏差）→ 当成立刻恢复，不出负数
    expect(parseRateLimit(rateLimited({ headers: { 'retry-after': 'Wed, 23 Dec 2026 09:59:00 GMT' } }), NOW)?.retryAfterMs).toBe(0);
    // 看不懂的值不当成时间
    expect(parseRateLimit(rateLimited({ headers: { 'retry-after': 'later' } }), NOW)).toEqual({ source: 'none' });
  });

  it('响应头 x-ratelimit-reset-*：Unix 秒（可带小数）；几个窗口都有时取最晚的那个', () => {
    // NOW = 1798020000（2026-12-23T10:00:00Z）
    expect(parseRateLimit(rateLimited({ headers: { 'x-ratelimit-reset-requests': '1798020030.123' } }), NOW))
      .toEqual({ retryAfterMs: 30_123, resetsAt: new Date(NOW + 30_123).toISOString(), source: 'reset-header' });
    expect(parseRateLimit(rateLimited({ headers: { 'x-ratelimit-reset-requests': '1798020005', 'x-ratelimit-reset-tokens': '1798020060' } }), NOW)?.retryAfterMs)
      .toBe(60_000);
    // reset-header 不如 retry-after 直接：两个都有时以 retry-after 为准
    expect(parseRateLimit(rateLimited({ headers: { 'retry-after': '5', 'x-ratelimit-reset-tokens': '1798020060' } }), NOW))
      .toEqual({ retryAfterMs: 5000, source: 'retry-after' });
  });

  it('错误正文里的说法：try again in 22s / retry after 1.3 seconds / 3 minutes', () => {
    const e1 = rateLimited(); e1.message = 'Rate limit reached. Please try again in 22s.';
    expect(parseRateLimit(e1, NOW)).toEqual({ retryAfterMs: 22_000, source: 'message' });
    const e2 = rateLimited(); e2.message = 'rate_limit_error: retry after 1.3 seconds';
    expect(parseRateLimit(e2, NOW)).toEqual({ retryAfterMs: 1300, source: 'message' });
    const e3 = rateLimited(); e3.message = 'Try again in 3 minutes';
    expect(parseRateLimit(e3, NOW)).toEqual({ retryAfterMs: 180_000, source: 'message' });
    const e4 = rateLimited(); e4.message = 'please retry in 800ms';
    expect(parseRateLimit(e4, NOW)).toEqual({ retryAfterMs: 800, source: 'message' });
  });

  it('读不出来就如实说"没有"（source: none），不猜；不是 429 → null', () => {
    expect(parseRateLimit(rateLimited(), NOW)).toEqual({ source: 'none' });
    expect(parseRateLimit(rateLimited({ headers: { 'x-request-id': 'abc' } }), NOW)).toEqual({ source: 'none' });
    expect(parseRateLimit(Object.assign(new Error('rate limited'), { status: 503 }), NOW)).toBeNull();
    expect(parseRateLimit(new Error('no status'), NOW)).toBeNull();
    expect(parseRateLimit(null, NOW)).toBeNull();
  });
});

describe('怎么说', () => {
  it('带恢复时间的：说多久恢复、第几次重试、多久后真的再发；没有的：明说服务端没说', () => {
    expect(describeRateLimit({ retryAfterMs: 20_000, source: 'retry-after', attempt: 2, delayMs: 1000 }))
      .toBe('模型服务限流（HTTP 429）：服务端说约 20 秒后恢复；第 2 次重试在约 1 秒后发出');
    expect(describeRateLimit({ retryAfterMs: 125_000, source: 'message', attempt: 1, delayMs: 400 }))
      .toBe('模型服务限流（HTTP 429）：服务端说约 2 分钟后恢复；第 1 次重试在 400 毫秒后发出');
    expect(describeRateLimit({ source: 'none', attempt: 3, delayMs: 8000 }))
      .toBe('模型服务限流（HTTP 429）：服务端没有说明何时恢复；第 3 次重试在约 8 秒后发出');
  });

  it('重试耗尽后补在错误信息后面的一句', () => {
    expect(recoveryHint({ retryAfterMs: 30_000, source: 'retry-after' })).toBe('（模型服务限流：约 30 秒后恢复）');
    expect(recoveryHint({ source: 'none' })).toBe('（模型服务限流：服务端没有说明何时恢复）');
  });
});

describe('重试时的通知（只观测，不改重试节奏）', () => {
  const POLICY: RetryPolicy = { maxRetries: 3, baseDelayMs: 1, maxDelayMs: 8 };

  it('每次因 429 重试都通知一次：第几次、等多久再发、服务端说多久恢复；5xx 不通知', async () => {
    const seen: Array<Record<string, any>> = [];
    let calls = 0;
    const delays: number[] = [];
    await withRateLimitObserver(info => { seen.push({ ...info }); }, async () => {
      await withRetry(async () => {
        calls++;
        if (calls <= 2) throw rateLimited({ headers: { 'retry-after': '60' } });
        if (calls === 3) throw Object.assign(new Error('boom'), { status: 503 });
        return 'ok';
      }, POLICY, { onRetry: (_a, delay) => { delays.push(delay); } });
    });
    expect(calls).toBe(4);
    expect(seen).toHaveLength(2);                                   // 两次 429 各一次；503 那次不算
    expect(seen.map(s => s.attempt)).toEqual([1, 2]);
    expect(seen[0]).toMatchObject({ retryAfterMs: 60_000, source: 'retry-after', error: '[HTTP 429] rate limited' });
    // 不改节奏：服务端说等 60 秒，实际还是按自己的退避等（≤ maxDelayMs）——要不要照服务端的等，留给之后决定
    expect(seen.map(s => s.delayMs)).toEqual(delays.slice(0, 2));
    expect(delays.every(d => d <= POLICY.maxDelayMs)).toBe(true);
  });

  it('重试耗尽后不再通知（那不是"要重试"，而是失败）；没有设观察者时老调用方不受影响', async () => {
    const seen: Array<Record<string, any>> = [];
    let calls = 0;
    await expect(withRateLimitObserver(info => { seen.push({ ...info }); }, () =>
      withRetry(async () => { calls++; throw rateLimited({ headers: { 'retry-after': '1' } }); }, { maxRetries: 1, baseDelayMs: 1, maxDelayMs: 2 }),
    )).rejects.toThrow('rate limited');
    expect(calls).toBe(2);                                          // 首次 + 重试 1 次；耗尽后抛出
    expect(seen.map(s => s.attempt)).toEqual([1]);

    let plainCalls = 0;
    await expect(withRetry(async () => { plainCalls++; throw rateLimited(); }, { maxRetries: 1, baseDelayMs: 1, maxDelayMs: 2 }))
      .rejects.toThrow('rate limited');
    expect(plainCalls).toBe(2);
  });

  it('并发调用互不串线：各自的观察者只收到自己那次调用里的限流', async () => {
    const mine: string[] = [];
    const theirs: string[] = [];
    const failing = (tag: string, n: number) => {
      let k = 0;
      return withRetry(async () => {
        k++;
        if (k <= n) { const e = rateLimited(); e.message = tag; throw e; }
        return tag;
      }, { maxRetries: 3, baseDelayMs: 1, maxDelayMs: 2 });
    };
    await Promise.all([
      withRateLimitObserver(info => { mine.push(info.error); }, () => failing('mine', 2)),
      withRateLimitObserver(info => { theirs.push(info.error); }, () => failing('theirs', 1)),
    ]);
    expect(mine).toEqual(['[HTTP 429] mine', '[HTTP 429] mine']);
    expect(theirs).toEqual(['[HTTP 429] theirs']);
  });
});

// ─── SDK 内部重试时的 429：只有 fetch 层看得见 ──────────────────────────────
// 真机核对（2026-12-23）发现：模型的 SDK 默认自己先重试 2 次（照服务端的 retry-after 等），放弃了才把错误抛到
// 平台的重试层。只守着重试层，每一次 429 都看不见。所以在交给 SDK 的 fetch 外再包一层：每一个 429 响应都通知。

describe('fetch 层：SDK 自己重试时的每一次 429', () => {
  it('包一层 fetch：拿到 429 响应就通知（by: sdk，恢复时间从响应头读）；别的状态码不通知；没挂观察者也不出错', async () => {
    const seen: Array<Record<string, any>> = [];
    const limited = withRateLimitObservation(async () => new Response('{"error":{}}', { status: 429, headers: { 'retry-after-ms': '1500', 'x-request-id': 'abc' } }) as any);
    await withRateLimitObserver(info => { seen.push({ ...info }); }, () => limited('http://unit.test/v1/chat/completions', { method: 'POST' }));
    expect(seen).toEqual([{ retryAfterMs: 1500, source: 'retry-after', by: 'sdk', error: '[HTTP 429]' }]);

    const ok = withRateLimitObservation(async () => new Response('{}', { status: 200 }) as any);
    await withRateLimitObserver(info => { seen.push({ ...info }); }, () => ok('http://unit.test/v1/x', { method: 'POST' }));
    expect(seen).toHaveLength(1);

    const noInfo = withRateLimitObservation(async () => new Response('', { status: 429 }) as any);
    await withRateLimitObserver(info => { seen.push({ ...info }); }, () => noInfo('http://unit.test/v1/x', { method: 'POST' }));
    expect(seen[1]).toEqual({ source: 'none', by: 'sdk', error: '[HTTP 429]' });
    await limited('http://unit.test/v1/x', { method: 'POST' });                 // 没挂观察者：照常返回响应
  });

  it('retry-after-ms 优先于 retry-after（和 SDK 的取法一致）；两者都没有才轮到 reset 响应头', () => {
    expect(parseRateLimit(rateLimited({ headers: { 'retry-after-ms': '1500', 'retry-after': '20' } }), NOW))
      .toEqual({ retryAfterMs: 1500, source: 'retry-after' });
    expect(parseRateLimit(rateLimited({ headers: { 'retry-after-ms': 'soon', 'x-ratelimit-reset-tokens': '1798020010' } }), NOW)?.retryAfterMs).toBe(10_000);
  });

  it('给 SDK 的那一句：服务端说多久恢复（或明说没说）+ "模型 SDK 正在自己重试"', () => {
    expect(describeRateLimit({ retryAfterMs: 20_000, source: 'retry-after', by: 'sdk', error: '[HTTP 429]' }))
      .toBe('模型服务限流（HTTP 429）：服务端说约 20 秒后恢复；模型 SDK 正在按服务端给的时间自己重试');
    expect(describeRateLimit({ source: 'none', by: 'sdk', error: '[HTTP 429]' }))
      .toBe('模型服务限流（HTTP 429）：服务端没有说明何时恢复；模型 SDK 正在自己重试');
  });
});

describe('真的 OpenAI SDK + 回环地址上的桩：两层重试各自记一条', () => {
  const servers: Server[] = [];
  afterAll(async () => { await Promise.all(servers.map(s => new Promise(r => s.close(() => r(null))))); });

  /** 回环地址上的桩：前 limit 次请求回 429（retry-after-ms: 20，SDK 会照它等），其余回一段流式回答 */
  async function stub(limit: number): Promise<{ baseUrl: string; hits: () => number }> {
    let hits = 0;
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', c => { body += c; });
      req.on('end', () => {
        hits++;
        if (hits <= limit) {
          res.writeHead(429, { 'content-type': 'application/json', 'retry-after-ms': '20' });
          res.end(JSON.stringify({ error: { message: 'rate limited', type: 'rate_limit_error' } }));
          return;
        }
        let stream = false;
        try { stream = Boolean(JSON.parse(body).stream); } catch { /* 不是 JSON */ }
        const message = { role: 'assistant', content: '好了' };
        if (!stream) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ id: 'c', object: 'chat.completion', created: 1, model: 'm', choices: [{ index: 0, message, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
          return;
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const chunk = (delta: object, finish: string | null, usage?: object) => `data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta, finish_reason: finish }], ...(usage ? { usage } : {}) })}\n\n`;
        res.write(chunk(message, null));
        res.write(chunk({}, 'stop', { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }));
        res.end('data: [DONE]\n\n');
      });
    });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
    servers.push(server);
    return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, hits: () => hits };
  }

  it('前两次 429、第三次成功：SDK 自己消化了（平台重试层没动），fetch 层记到两条 sdk 通知', async () => {
    const s = await stub(2);
    const provider = new OpenAICompatProvider({ provider: 'openai-compat', baseUrl: s.baseUrl, apiKey: 'k', model: 'm' }, { maxRetries: 2, baseDelayMs: 1, maxDelayMs: 2 });
    const seen: Array<Record<string, any>> = [];
    const r = await withRateLimitObserver(info => { seen.push({ ...info }); }, () => provider.stream(
      { messages: [{ role: 'user', content: 'hi' }] }, () => {}, undefined, { signal: undefined } as any,
    ));
    expect(r.content).toBe('好了');                                              // 前提：任务成功
    expect(s.hits()).toBe(3);                                                     // 前提：SDK 确实自己重试了两次
    expect(seen.map(e => [e.by, e.retryAfterMs])).toEqual([['sdk', 20], ['sdk', 20]]);
    expect(seen.every(e => e.attempt === undefined)).toBe(true);                   // SDK 那一层不知道是第几次，不编
  }, 20_000);

  it('一直 429：SDK 每轮 3 次请求各记一条 sdk 通知，放弃后平台重试层再重试 1 轮并记 1 条 runtime 通知，最后抛出', async () => {
    const s = await stub(99);
    const provider = new OpenAICompatProvider({ provider: 'openai-compat', baseUrl: s.baseUrl, apiKey: 'k', model: 'm' }, { maxRetries: 1, baseDelayMs: 1, maxDelayMs: 2 });
    const seen: Array<Record<string, any>> = [];
    await expect(withRateLimitObserver(info => { seen.push({ ...info }); }, () => provider.stream(
      { messages: [{ role: 'user', content: 'hi' }] }, () => {}, undefined, { signal: undefined } as any,
    ))).rejects.toThrow();
    // 首次 + SDK 内部 2 次 = 3 个请求；平台重试 1 轮又 3 个
    expect(s.hits()).toBe(6);
    expect(seen.filter(e => e.by === 'sdk')).toHaveLength(6);
    expect(seen.filter(e => e.by === 'runtime').map(e => [e.attempt, e.retryAfterMs])).toEqual([[1, 20]]);
  }, 20_000);

  it('另一家 SDK（Anthropic 原生协议）同样包着这一层：429 两次后成功 → 两条 sdk 通知', async () => {
    let hits = 0;
    const server = createServer((req, res) => {
      req.on('data', () => {});
      req.on('end', () => {
        hits++;
        if (hits <= 2) {
          res.writeHead(429, { 'content-type': 'application/json', 'retry-after-ms': '20' });
          res.end(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'rate limited' } }));
          return;
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const send = (type: string, data: Record<string, unknown>) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
        res.write(send('message_start', { message: { id: 'msg_1', type: 'message', role: 'assistant', model: 'm', content: [], stop_reason: null, usage: { input_tokens: 5, output_tokens: 1 } } }));
        res.write(send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } }));
        res.write(send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: '好了' } }));
        res.write(send('content_block_stop', { index: 0 }));
        res.write(send('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 3 } }));
        res.write(send('message_stop', {}));
        res.end();
      });
    });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
    servers.push(server);

    const provider = new AnthropicProvider(
      { provider: 'anthropic', baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, apiKey: 'k', model: 'm' },
      { maxRetries: 2, baseDelayMs: 1, maxDelayMs: 2 },
    );
    const seen: Array<Record<string, any>> = [];
    const r = await withRateLimitObserver(info => { seen.push({ ...info }); }, () => provider.stream(
      { messages: [{ role: 'user', content: 'hi' }] }, () => {}, undefined,
    ));
    expect(r.content).toBe('好了');                                              // 前提：任务成功
    expect(hits).toBe(3);                                                         // 前提：SDK 确实自己重试了两次
    expect(seen.map(e => [e.by, e.retryAfterMs])).toEqual([['sdk', 20], ['sdk', 20]]);
  }, 20_000);
});
