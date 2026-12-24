import { describe, it, expect } from 'vitest';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { OpenAICompatProvider, mergeExtraBody, makeCaFetch, assertCaCert, RESERVED_BODY_KEYS } from '../openai-compat.js';
import { withRateLimitObserver } from '../retry.js';
import type { ChatRequest } from '../types.js';
import { TEST_CERT_PEM } from './fixtures/test-cert.js';

/**
 * 自建模型服务的两样通用能力（2026-12-17）：
 *  ① 每个模型配置可以带"额外请求体字段"（如思考档位、思考预算）——各家兼容端点的扩展参数都是顶层字段；
 *  ② 每个模型配置可以带自己的 CA 证书——私有部署常用自签证书，既要信任它，又要保留主机名校验（不许 -k）。
 * 这里不放任何真实的地址、模型名或证书：证书是一份专门为测试生成的自签证书。
 */


const policy = { maxRetries: 0, baseDelayMs: 1, maxDelayMs: 1 } as any;
const req = { messages: [{ role: 'user', content: 'hi' }] } as unknown as ChatRequest;

/** 记录请求参数的桩客户端：非流式返回固定响应；流式返回一段可迭代的数据 */
function stubClient() {
  const calls: any[] = [];
  let streaming = false;
  const client = {
    chat: {
      completions: {
        async create(params: any) {
          calls.push(params);
          if (streaming) {
            return (async function* () { yield { choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }; })();
          }
          return { choices: [{ message: { content: 'ok', tool_calls: [] }, finish_reason: 'stop' }], usage: {} };
        },
      },
    },
  };
  return { client, calls, useStream: () => { streaming = true; } };
}

const make = (client: any, extraBody?: Record<string, unknown>) => new OpenAICompatProvider(
  { provider: 'openai-compat', baseUrl: 'https://example.test/v1', apiKey: 'k', model: 'm', clientOverride: client, ...(extraBody ? { extraBody } : {}) } as any,
  policy,
);

describe('额外请求体字段', () => {
  it('非流式：字段原样出现在请求体顶层', async () => {
    const s = stubClient();
    await make(s.client, { reasoning_effort: 'low', reasoning_budget_tokens: 512, top_k: 20 }).complete(req);
    expect(s.calls).toHaveLength(1);
    expect(s.calls[0]).toMatchObject({ model: 'm', reasoning_effort: 'low', reasoning_budget_tokens: 512, top_k: 20 });
  });

  it('流式：同样带上（两条路径都要改——历史上流式丢过工具定义）', async () => {
    const s = stubClient();
    s.useStream();
    await make(s.client, { reasoning_effort: 'low' }).stream(req, () => {});
    expect(s.calls).toHaveLength(1);
    expect(s.calls[0]).toMatchObject({ stream: true, reasoning_effort: 'low' });
  });

  it('不能覆盖运行时管理的字段（模型 / 消息 / 工具 / 流式开关等）', async () => {
    const s = stubClient();
    const evil: Record<string, unknown> = { model: 'evil', messages: [], tools: [], stream: true, tool_choice: 'none', n: 5, top_k: 7 };
    await make(s.client, evil).complete(req);
    const p = s.calls[0];
    expect(p.model).toBe('m');
    expect(p.messages).toHaveLength(1);
    expect(p.tools).toBeUndefined();
    expect(p.stream).toBeUndefined();
    expect(p.tool_choice).toBeUndefined();
    expect(p.n).toBeUndefined();
    expect(p.top_k).toBe(7);
  });

  it('没有配置时请求体与原来一模一样（不多出任何键）', async () => {
    const s = stubClient();
    await make(s.client).complete(req);
    expect(Object.keys(s.calls[0]).sort()).toEqual(['max_tokens', 'messages', 'model', 'temperature']);
    await make(s.client).complete(req);
    expect(Object.keys(s.calls[1]).sort()).toEqual(['max_tokens', 'messages', 'model', 'temperature']);
  });

  it('mergeExtraBody：返回新对象；保留字段被丢掉；没有额外字段时原样返回等价对象', () => {
    const params = { model: 'm', messages: [1] };
    const out = mergeExtraBody(params, { a: 1, model: 'x', stream: true });
    expect(out).toEqual({ model: 'm', messages: [1], a: 1 });
    expect(params).toEqual({ model: 'm', messages: [1] });
    expect(mergeExtraBody(params, undefined)).toEqual(params);
    for (const key of RESERVED_BODY_KEYS) expect(key in mergeExtraBody({}, { [key]: 1 })).toBe(false);
  });
});

/** 可注入的 https 传输：记下每次请求的地址 / 选项 / 写入的请求体，并回一段响应 */
function fakeTransport(statusCode = 200, body = '{"ok":1}', headers: Record<string, string> = { 'content-type': 'application/json', 'x-a': '1' }) {
  const requests: Array<{ url: string; options: any; agentOptions: any }> = [];
  const writes: any[] = [];
  class FakeAgent { options: any; constructor(options: any) { this.options = options; } }
  const transport: any = {
    Agent: FakeAgent,
    request(url: any, options: any, callback: (res: any) => void) {
      const agentOptions = options.agent instanceof FakeAgent ? options.agent.options : undefined;
      requests.push({ url: String(url), options, agentOptions });
      const r: any = new EventEmitter();
      r.write = (chunk: any) => { writes.push(chunk); return true; };
      r.end = () => {
        const res: any = new Readable({ read() { /* */ } });
        res.statusCode = statusCode;
        res.statusMessage = 'OK';
        res.headers = headers;
        res.push(body);
        res.push(null);
        setTimeout(() => callback(res), 0);
      };
      return r;
    },
  };
  return { transport, requests, writes, FakeAgent };
}

describe('自带 CA 证书的请求通道', () => {
  it('证书交给传输层（ca），并且没有关闭主机名校验（没有 rejectUnauthorized:false）', async () => {
    const t = fakeTransport();
    const fetchWithCa = makeCaFetch(TEST_CERT_PEM, t.transport);
    const res = await fetchWithCa('https://example.test/v1/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"q":1}' });
    expect(res.status).toBe(200);
    expect(res.headers.get('x-a')).toBe('1');
    expect(await res.text()).toBe('{"ok":1}');
    expect(t.requests).toHaveLength(1);
    expect(t.requests[0].url).toBe('https://example.test/v1/chat/completions');
    expect(t.requests[0].options.method).toBe('POST');
    expect(t.requests[0].options.headers['content-type']).toBe('application/json');
    expect(t.requests[0].agentOptions.ca).toBe(TEST_CERT_PEM);
    // 两种"关掉主机名校验"的写法都不许出现：整体跳过校验，或者把主机名比对换成"恒通过"
    expect(t.requests[0].agentOptions.rejectUnauthorized).toBeUndefined();
    expect(t.requests[0].options.rejectUnauthorized).toBeUndefined();
    expect(t.requests[0].agentOptions.checkServerIdentity).toBeUndefined();
    expect(t.requests[0].options.checkServerIdentity).toBeUndefined();
  });

  it('中止信号原样交给传输层（取消要能真正打断请求）', async () => {
    const t = fakeTransport();
    const controller = new AbortController();
    await makeCaFetch(TEST_CERT_PEM, t.transport)('https://example.test/v1/x', { method: 'POST', signal: controller.signal });
    expect(t.requests[0].options.signal).toBe(controller.signal);
  });

  it('错误状态码原样返回（401 / 500 等由上层按错误处理）', async () => {
    const t = fakeTransport(401, '{"error":"unauthorized"}');
    const res = await makeCaFetch(TEST_CERT_PEM, t.transport)('https://example.test/v1/models', { method: 'GET' });
    expect(res.status).toBe(401);
    expect(res.ok).toBe(false);
    expect(await res.json()).toEqual({ error: 'unauthorized' });
    expect(t.requests[0].options.method).toBe('GET');
  });

  it('非 https 的地址不经过这条通道（照常走全局 fetch，http 端点不受影响）', async () => {
    const t = fakeTransport();
    const real = globalThis.fetch;
    const seen: string[] = [];
    (globalThis as any).fetch = async (url: any) => { seen.push(String(url)); return new Response('plain', { status: 200 }); };
    try {
      const res = await makeCaFetch(TEST_CERT_PEM, t.transport)('http://example.test/v1/x', { method: 'GET' });
      expect(await res.text()).toBe('plain');
    } finally {
      (globalThis as any).fetch = real;
    }
    expect(seen).toEqual(['http://example.test/v1/x']);
    expect(t.requests).toHaveLength(0);
  });

  it('传入的不是证书 → 构造时就报错（不是等到请求时才失败），并说明是哪一种不对', () => {
    const t = fakeTransport();
    // 根本不是 PEM
    expect(() => makeCaFetch('hello', t.transport)).toThrow(/CA 证书格式不对/);
    // 长得像 PEM、内容却解析不了
    expect(() => makeCaFetch('-----BEGIN CERTIFICATE-----\nabc\n-----END CERTIFICATE-----', t.transport)).toThrow(/CA 证书无法解析/);
    // 传成了私钥
    expect(() => makeCaFetch('-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----', t.transport)).toThrow(/CA 证书格式不对/);
    expect(t.requests).toHaveLength(0);
    // 去掉首尾空白后原样返回
    expect(assertCaCert(`  \n${TEST_CERT_PEM}\n `)).toBe(TEST_CERT_PEM);
  });

  it('请求体原样写出，并写明长度——按字节算（含中文时字节数多于字符数）；连接可复用', async () => {
    const t = fakeTransport();
    const payload = JSON.stringify({ q: '中文' });
    await makeCaFetch(TEST_CERT_PEM, t.transport)('https://example.test/v1/x', { method: 'POST', body: payload });
    expect(Buffer.byteLength(payload)).toBeGreaterThan(payload.length); // 前提：这个例子的字节数确实多于字符数
    expect(t.writes.join('')).toBe(payload);
    expect(t.requests[0].options.headers['content-length']).toBe(String(Buffer.byteLength(payload)));
    expect(t.requests[0].agentOptions.keepAlive).toBe(true);
  });

  it('没有请求体就不写长度（GET 请求不带 content-length）', async () => {
    const t = fakeTransport();
    await makeCaFetch(TEST_CERT_PEM, t.transport)('https://example.test/v1/models', { method: 'GET' });
    expect(t.requests[0].options.headers['content-length']).toBeUndefined();
    expect(t.writes).toHaveLength(0);
  });

  it('同一张证书、同一条传输：多次创建通道共用同一个连接池（按 run 路由时每个 run 都建一套客户端，不能越积越多）', async () => {
    const t = fakeTransport();
    const agents = () => t.requests.map(r => r.options.agent);
    // 同一份证书文本（首尾空白不同也算同一张）
    await makeCaFetch(TEST_CERT_PEM, t.transport)('https://example.test/v1/a', { method: 'POST', body: '{}' });
    await makeCaFetch(`  ${TEST_CERT_PEM}\n`, t.transport)('https://example.test/v1/b', { method: 'POST', body: '{}' });
    expect(t.requests).toHaveLength(2);
    expect(agents()[0]).toBe(agents()[1]);
    // 换一条传输（相当于换了一套网络）→ 各用各的连接池
    const other = fakeTransport();
    await makeCaFetch(TEST_CERT_PEM, other.transport)('https://example.test/v1/c', { method: 'POST', body: '{}' });
    expect(other.requests[0].options.agent).not.toBe(agents()[0]);
  });

  it('流式响应：响应头保留，响应体按流读出、内容与顺序不变', async () => {
    const sse = [
      'data: {"choices":[{"delta":{"content":"你"},"finish_reason":null}]}',
      '',
      'data: {"choices":[{"delta":{"content":"好"},"finish_reason":"stop"}]}',
      '',
      'data: [DONE]',
      '',
    ].join('\n');
    const t = fakeTransport(200, sse, { 'content-type': 'text/event-stream' });
    const res = await makeCaFetch(TEST_CERT_PEM, t.transport)('https://example.test/v1/chat/completions', { method: 'POST', body: '{}' });
    expect(res.headers.get('content-type')).toBe('text/event-stream');
    expect(res.body).toBeInstanceOf(ReadableStream);
    expect(await new Response(res.body).text()).toBe(sse);
  });

  it('配了证书的配置 → 自定义 fetch 在里面；没配 → 里面就是此刻的全局 fetch。两种的外面都包着限流观测（SDK 自己重试时的 429 只有这里看得见）', async () => {
    // clientOptions(config) 就是构造 OpenAI 客户端时用的参数（静态方法，便于断言）
    const withCa = (OpenAICompatProvider as any).clientOptions({ baseUrl: 'https://example.test/v1', apiKey: 'k', caCert: TEST_CERT_PEM });
    const without = (OpenAICompatProvider as any).clientOptions({ baseUrl: 'https://example.test/v1', apiKey: 'k' });
    expect(typeof withCa.fetch).toBe('function');
    expect(typeof without.fetch).toBe('function');
    expect(withCa.baseURL).toBe('https://example.test/v1');
    expect(without.apiKey).toBe('k');

    // 没配证书：请求原样交给全局 fetch（构造之后再换全局 fetch 也跟得上），响应原样返回；429 会通知限流观察者
    const real = globalThis.fetch;
    let calls = 0;
    (globalThis as any).fetch = async () => { calls++; return new Response('limited', { status: 429, headers: { 'retry-after-ms': '25' } }); };
    const seen: Array<Record<string, any>> = [];
    try {
      const res = await withRateLimitObserver(info => { seen.push({ ...info }); }, () => without.fetch('http://unit.test/v1/x', { method: 'POST' }));
      expect(calls).toBe(1);
      expect(res.status).toBe(429);                                   // 响应原样交还 SDK，观测不影响请求
      expect(await res.text()).toBe('limited');
      expect(seen).toEqual([{ retryAfterMs: 25, source: 'retry-after', by: 'sdk', error: '[HTTP 429]' }]);
    } finally {
      (globalThis as any).fetch = real;
    }
  });
});

describe('与 OpenAI SDK 的衔接（真实 SDK 客户端，网络层换成桩）', () => {
  it('SDK 发出的请求确实走我们提供的通道：方法 / 地址 / 鉴权头 / 请求体原样，额外字段在请求体顶层', async () => {
    const real = globalThis.fetch;
    const seen: Array<{ url: string; method?: string; body?: any; authorization: string | null }> = [];
    (globalThis as any).fetch = async (input: any, init?: any) => {
      seen.push({ url: String(input), method: init?.method, body: init?.body, authorization: new Headers(init?.headers).get('authorization') });
      return new Response(
        JSON.stringify({ choices: [{ message: { content: 'pong' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };
    try {
      // 不注入桩客户端：这里用 SDK 真实的请求组装，只把最底层的网络换成桩（地址用 http，走通道的直通分支）
      const provider = new OpenAICompatProvider(
        { provider: 'openai-compat', baseUrl: 'http://unit.test/v1', apiKey: 'k', model: 'm', caCert: TEST_CERT_PEM, extraBody: { reasoning_effort: 'low' } } as any,
        policy,
      );
      const res = await provider.complete(req);
      expect(res.content).toBe('pong');
    } finally {
      (globalThis as any).fetch = real;
    }
    expect(seen).toHaveLength(1);
    expect(seen[0].url).toBe('http://unit.test/v1/chat/completions');
    expect(seen[0].method).toBe('POST');
    expect(seen[0].authorization).toBe('Bearer k');
    expect(JSON.parse(seen[0].body)).toMatchObject({ model: 'm', max_tokens: 4096, reasoning_effort: 'low' });
  });
});
