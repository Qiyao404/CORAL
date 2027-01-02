import OpenAI from 'openai';
import https from 'node:https';
import type { IncomingMessage } from 'node:http';
import { Readable } from 'node:stream';
import { X509Certificate } from 'node:crypto';
import type {
  ChatProvider, ChatRequest, ChatResponse, ChatMessage, ChatUsage, ProviderConfig, StopReason, ToolCall,
} from './types.js';
import { withRetry, classifyProviderError, describeError, withRateLimitObservation, type RetryPolicy } from './retry.js';

/**
 * 自建模型服务的两样通用能力（2026-12-17）：每个模型配置可以带——
 *  · extraBody：额外请求体字段（各家兼容端点的思考档位、思考预算等都是请求体顶层字段）
 *  · caCert：自己的 CA 证书（私有部署常用自签证书）。要信任它，同时保留主机名校验——
 *    不用"跳过校验"那种做法：那等于对任何人敞开。
 */

/** 由运行时管理、不允许被"额外请求体字段"覆盖的键——覆盖它们等于换掉模型 / 消息 / 工具 / 流式开关 */
export const RESERVED_BODY_KEYS: readonly string[] = [
  'model', 'messages', 'tools', 'tool_choice', 'function_call', 'functions',
  'stream', 'stream_options', 'response_format', 'n',
];

/** 把额外字段并进请求体：保留字段与 undefined 值被跳过；没有额外字段时原样返回 */
export function mergeExtraBody<T extends object>(params: T, extra?: Record<string, unknown> | null): T & Record<string, unknown> {
  if (!extra || typeof extra !== 'object' || Array.isArray(extra)) return params as T & Record<string, unknown>;
  const out: Record<string, unknown> = { ...(params as Record<string, unknown>) };
  for (const [key, value] of Object.entries(extra)) {
    if (RESERVED_BODY_KEYS.includes(key) || value === undefined) continue;
    out[key] = value;
  }
  return out as T & Record<string, unknown>;
}

/** 传输层（默认 node:https；测试注入） */
export type HttpsTransport = typeof https;

/**
 * 证书文本必须是能解析的 PEM 证书——错了在保存配置 / 建通道时就报错，而不是等到第一次请求才失败。
 * 返回去掉首尾空白的 PEM。
 */
export function assertCaCert(caPem: string): string {
  const pem = String(caPem ?? '').trim();
  if (!pem.startsWith('-----BEGIN CERTIFICATE-----')) {
    throw new Error('CA 证书格式不对：需要 PEM 格式的证书（以 -----BEGIN CERTIFICATE----- 开头）');
  }
  try {
    new X509Certificate(pem);
  } catch {
    throw new Error('CA 证书无法解析：不是合法的 PEM 证书');
  }
  return pem;
}

/** 连接池按"传输层 + 证书"缓存：同一个端点的每次模型调用共用一个连接池，不会越积越多（按 run 路由时每个 run 都会新建一套客户端） */
const agentCache = new WeakMap<HttpsTransport, Map<string, https.Agent>>();

function caAgent(pem: string, transport: HttpsTransport): https.Agent {
  let byPem = agentCache.get(transport);
  if (!byPem) {
    byPem = new Map();
    agentCache.set(transport, byPem);
  }
  let agent = byPem.get(pem);
  if (!agent) {
    // keepAlive：与 SDK 默认通道一致，复用连接（否则每次模型调用都要重新握手）
    agent = new transport.Agent({ ca: pem, keepAlive: true });
    byPem.set(pem, agent);
  }
  return agent;
}

/**
 * 做一个"信任指定 CA 证书"的 fetch：给 OpenAI SDK 用。
 * 证书交给传输层的 `ca`；不设 rejectUnauthorized:false —— 主机名校验照常进行
 * （证书是为哪个主机 / IP 签的，就只认那个）。非 https 地址不走这条通道。
 */
export function makeCaFetch(caPem: string, transport: HttpsTransport = https): typeof fetch {
  const pem = assertCaCert(caPem);
  const agent = caAgent(pem, transport);
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const isRequest = typeof input === 'object' && input !== null && !(input instanceof URL);
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (url.protocol !== 'https:') return fetch(input as any, init);
    const method = String(init?.method ?? (isRequest ? (input as Request).method : 'GET')).toUpperCase();
    const headers = new Headers(init?.headers ?? (isRequest ? (input as Request).headers : undefined));
    const rawBody = init?.body
      ?? (isRequest && method !== 'GET' && method !== 'HEAD' ? await (input as Request).arrayBuffer() : undefined);
    // 大小已知的请求体写明长度（与全局 fetch 的行为一致；有的服务端不收分块请求体）
    if (typeof rawBody === 'string' || rawBody instanceof Uint8Array) {
      headers.set('content-length', String(typeof rawBody === 'string' ? Buffer.byteLength(rawBody) : rawBody.byteLength));
    }
    const res = await new Promise<IncomingMessage>((resolve, reject) => {
      const r = transport.request(
        url,
        { method, headers: Object.fromEntries(headers.entries()), agent, ...(init?.signal ? { signal: init.signal } : {}) },
        resolve,
      );
      r.on('error', reject);
      if (rawBody != null) r.write(rawBody as any);
      r.end();
    });
    const headersOut = new Headers();
    for (const [key, value] of Object.entries(res.headers)) {
      if (value != null) headersOut.set(key, Array.isArray(value) ? value.join(', ') : String(value));
    }
    const status = res.statusCode ?? 0;
    if (method === 'HEAD' || status === 204 || status === 304) {
      res.resume();
      return new Response(null, { status, statusText: res.statusMessage ?? undefined, headers: headersOut });
    }
    return new Response(Readable.toWeb(res) as ReadableStream, { status, statusText: res.statusMessage ?? undefined, headers: headersOut });
  };
}

/**
 * 检测并解析 DSML 文本型工具调用（对包装形态免疫：全角 ｜ / ASCII 变体均可）。
 * 策略：统一 ｜→| 后按 `invoke name="..."` 分段，段内抽取 parameter 键值。
 * 无 DSML 或解析不出 → null。
 */
export function parseDsmlToolCalls(content: string): { toolCalls: ToolCall[]; remaining: string } | null {
  if (!content || !content.includes('DSML') || !content.includes('invoke')) return null;

  const norm = content.replace(/｜/g, '|'); // 全角 ｜ → |
  if (!norm.includes('invoke')) return null;

  const segs = norm.split(/invoke\s+name=/);
  const toolCalls: ToolCall[] = [];
  // segs[0] = 前导正文；之后每段 = "name">params... 直到下一个 invoke
  for (let i = 1; i < segs.length; i++) {
    const seg = segs[i];
    const nameM = seg.match(/^"([^"]+)"/);
    if (!nameM) continue;
    const name = nameM[1].trim();
    if (!name) continue;
    const rest = seg.slice(nameM[0].length);
    const input: Record<string, any> = {};
    // parameter name="k">VALUE</...parameter>（闭合标记形态不定 — 值取到下一个 < 为止）
    const paramRe = /parameter\s+name="([^"]+)"[^>]*>([\s\S]*?)(?=<\/\|*DSML|<(?:\|*DSML)?\s*invoke|<\/\|*DSML|$)/g;
    let pm: RegExpExecArray | null;
    while ((pm = paramRe.exec(rest)) !== null) {
      const key = pm[1];
      const rawValue = pm[2].replace(/\|*DSML\|*/g, '').replace(/^>|</g, '').trim();
      try {
        input[key] = JSON.parse(rawValue);
      } catch {
        input[key] = rawValue;
      }
    }
    toolCalls.push({ id: `dsml_${toolCalls.length}`, name, input });
  }
  if (toolCalls.length === 0) return null;

  // 正文 = 第一个 DSML 标记之前的自然语言部分
  const cut = Math.min(
    ...[norm.indexOf('<|'), norm.indexOf('<<')].filter(v => v >= 0).concat([norm.length])
  );
  const remaining = norm.slice(0, cut === norm.length ? contentCutIndex(content) : cut).trim();
  return { toolCalls, remaining };
}

function contentCutIndex(original: string): number {
  const i1 = original.indexOf('<｜');
  const i2 = original.indexOf('<<');
  const candidates = [i1, i2].filter(v => v >= 0);
  return candidates.length > 0 ? Math.min(...candidates) : original.length;
}

/**
 * M1-1：OpenAI 兼容端点 provider（DashScope / DeepSeek / OpenRouter / Ollama / OpenAI…）。
 * 传输层重试（网络/429/5xx）复用 providers/retry；中止信号直传 SDK。
 */
/**
 * 消息里的图片 → 兼容端点的内容块（说明文字在前、image_url 在后）。
 * 证据记录找不到的图片不悄悄丢掉：按文字说明没附上，也不发空图片块。
 */
export function imageContentParts(m: ChatMessage): Array<{ type: string; text?: string; image_url?: { url: string } }> {
  const missing = (m.images ?? []).filter(img => !img.dataUrl).map(img => img.name);
  const names = (m.images ?? []).map(i => i.name).join('、');
  const text = (m.role === 'tool' ? `[图片来自工具 ${m.toolName ?? ''} 的结果：${names}]` : m.content)
    + (missing.length ? `\n（这些图片已经找不到了，没有附上：${missing.join('、')}）` : '');
  const parts: any[] = [{ type: 'text', text }];
  for (const img of m.images ?? []) if (img.dataUrl) parts.push({ type: 'image_url', image_url: { url: img.dataUrl } });
  return parts;
}

export class OpenAICompatProvider implements ChatProvider {
  readonly id = 'openai-compat' as const;

  /** any：测试可注入桩客户端；SDK 重载类型对动态构造的参数过严 */
  private client: any;
  private model: string;
  private policy: RetryPolicy;
  /** 模型配置自带的额外请求体字段（思考档位 / 思考预算等） */
  private extra: Record<string, unknown> | undefined;

  constructor(config: ProviderConfig, defaultPolicy: RetryPolicy) {
    this.client = config.clientOverride ?? new OpenAI(OpenAICompatProvider.clientOptions(config));
    this.model = config.model;
    this.policy = defaultPolicy;
    this.extra = config.extraBody && typeof config.extraBody === 'object' && !Array.isArray(config.extraBody)
      ? config.extraBody
      : undefined;
  }

  /**
   * 构造 OpenAI 客户端用的参数：fetch 一律包一层限流观测（SDK 内部自己重试的那几次 429 只有这里看得见）；
   * 配了 CA 证书就换成"信任该证书、保留主机名校验"的 fetch，再包同一层。
   */
  static clientOptions(config: ProviderConfig): Record<string, unknown> {
    return {
      baseURL: config.baseUrl || undefined,
      apiKey: config.apiKey || 'placeholder',
      fetch: withRateLimitObservation(config.caCert ? makeCaFetch(config.caCert) : undefined),
    };
  }

  async complete(req: ChatRequest): Promise<ChatResponse> {
    const params: Record<string, any> = {
      ...mergeExtraBody({
        model: this.model,
        messages: this.toOpenAIMessages(req),
        temperature: req.temperature ?? 0.7,
        max_tokens: req.maxTokens ?? 4096,
      }, this.extra),
      ...(req.tools && req.tools.length > 0
        ? {
            tools: req.tools.map(t => ({
              type: 'function',
              function: { name: t.name, description: t.description, parameters: t.inputSchema },
            })),
          }
        : {}),
      ...(req.jsonMode ? { response_format: { type: 'json_object' as const } } : {}),
    };

    const response: any = await this.call(
      () => this.client.chat.completions.create(params, { signal: req.signal }),
      req.signal
    );

    const choice = response.choices[0];
    const message = choice?.message ?? {};
    const rawCalls = (message.tool_calls ?? []) as any[];

    const result: ChatResponse = {
      content: message.content ?? '',
      toolCalls: rawCalls
        .filter(c => c?.type === 'function' || c?.function)
        .map(c => ({
          id: c.id ?? '',
          name: c.function?.name ?? '',
          input: safeParseJson(c.function?.arguments),
        })),
      usage: {
        inputTokens: response.usage?.prompt_tokens ?? 0,
        outputTokens: response.usage?.completion_tokens ?? 0,
        // 用量打点：某兼容接口响应里的缓存命中数（无该字段时保持 undefined）
        ...(typeof response.usage?.prompt_tokens_details?.cached_tokens === 'number'
          ? { cachedTokens: response.usage.prompt_tokens_details.cached_tokens }
          : {}),
      },
      stopReason: mapStopReason(choice?.finish_reason),
    };
    return normalizeDegradedToolCalls(result);
  }

  async stream(req: ChatRequest, onChunk: (delta: string) => void, onReasoning?: (delta: string) => void): Promise<ChatResponse> {
    const params: Record<string, any> = {
      ...mergeExtraBody({
        model: this.model,
        messages: this.toOpenAIMessages(req),
        temperature: req.temperature ?? 0.7,
        max_tokens: req.maxTokens ?? 4096,
        stream: true,
      }, this.extra),
      // REG-01（审查 P0）：stream 此前丢失 tools — agent loop 主路径（chatStream）下
      // 模型收不到 function 定义，全靠 DSML 退化归一化兜底才"看起来正常"
      ...(req.tools && req.tools.length > 0
        ? {
            tools: req.tools.map(t => ({
              type: 'function',
              function: { name: t.name, description: t.description, parameters: t.inputSchema },
            })),
          }
        : {}),
      ...(req.jsonMode ? { response_format: { type: 'json_object' as const } } : {}),
    };

    let full = '';
    let finishReason: string | undefined;
    let usage: ChatUsage = { inputTokens: 0, outputTokens: 0 };
    // 工具调用分片按 index 组装（流式下 function.arguments 逐段到达）
    const toolAcc = new Map<number, { id: string; name: string; args: string }>();
    // M0-4 语义保留：已向消费者交付过 chunk 则不重试（避免重复输出）
    let delivered = false;
    // DSML 抑制 v3：显示缓冲 — 末尾疑似标记前缀/标记延续的内容扣住不发
    let pending = '';
    let emitted = 0;

    // 可安全下发的长度：最后一个 '<' 若开启疑似标记（<｜ / << 的前缀或延续）→ 扣住其后全部
    // 审查 P3：有限窗口 — 扣留超过 WITHHOLD_LIMIT 字符仍无法确认标记（如正文里的 "a << b"）
    // 判为普通文本放行；确认是标记前缀（<｜ 或 << 开头）则继续扣到流尾（由 full 收口）
    const WITHHOLD_LIMIT = 24;
    const safeLen = (buf: string): number => {
      const lt = buf.lastIndexOf('<');
      if (lt < 0) return buf.length;
      const tail = buf.slice(lt);
      const potential = '<｜'.startsWith(tail) || '<<'.startsWith(tail);
      const confirmed = tail.startsWith('<｜') || tail.startsWith('<<');
      if (confirmed) {
        // 确认标记形态：再看后续是否出现 invoke（DSML 调用）— 没有则只扣标记本身
        if (tail.length > WITHHOLD_LIMIT && !/\s*(invoke|DSML)/.test(tail.slice(0, WITHHOLD_LIMIT))) {
          return buf.length; // 像 "a << b" 这类普通文本：放行
        }
        return lt;
      }
      return potential ? lt : buf.length;
    };

    await withRetry(
      async () => {
        // 重试边界重置（审查 P1）：full/toolAcc 不重置会把第一次的半截内容与
        // 工具分片拼进第二次结果（'<' 开头被扣留或工具分片已到达时 delivered=false）
        pending = ''; emitted = 0; full = ''; toolAcc.clear(); finishReason = undefined;
        const stream = await this.client.chat.completions.create(params, { signal: req.signal });
        for await (const chunk of stream as any) {
          const delta = chunk?.choices?.[0]?.delta;
          if (chunk?.usage) {
            // 用量打点：缓存命中数随 usage 分片到达（该分片缺此字段时沿用已收到的值）
            const cached = typeof chunk.usage.prompt_tokens_details?.cached_tokens === 'number'
              ? chunk.usage.prompt_tokens_details.cached_tokens
              : usage.cachedTokens;
            usage = {
              inputTokens: chunk.usage.prompt_tokens ?? usage.inputTokens,
              outputTokens: chunk.usage.completion_tokens ?? usage.outputTokens,
              ...(cached !== undefined ? { cachedTokens: cached } : {}),
            };
          }
          // 推理模型的思考过程：reasoning_content（多数兼容端点）或 reasoning（个别网关）。
          // 只转发给界面，不计入 full — 思考不是回答，不能进对话历史
          const reasoning = delta?.reasoning_content ?? delta?.reasoning;
          if (typeof reasoning === 'string' && reasoning) {
            try { onReasoning?.(reasoning); } catch { /* 消费者异常不中断流 */ }
          }
          if (delta?.content) {
            full += delta.content;
            // DSML 抑制 v3（标记感知扣留）：
            // '<' 与 '｜' 常在不同 delta 到达。策略：pending 中最后一个 '<'
            // 之后若为疑似标记（<｜ / << 的前缀或延续）→ 扣住其后内容不发；
            // 确认是普通文本（'<' 后跟其他字符）→ 全部放行。
            // 绝不提前退出流 — 剩余 chunk（含 tool_calls 分片/finish_reason）必须继续消费。
            pending += delta.content;
            const cut = safeLen(pending);
            if (cut > emitted) {
              const out = pending.slice(emitted, cut);
              emitted = cut;
              delivered = true;
              try { onChunk(out); } catch { /* 消费者异常不中断流 */ }
            }
          }
          for (const tc of delta?.tool_calls ?? []) {
            const slot = toolAcc.get(tc.index) ?? { id: '', name: '', args: '' };
            if (tc.id) slot.id = tc.id;
            if (tc.function?.name) slot.name = tc.function.name;
            if (tc.function?.arguments) slot.args += tc.function.arguments;
            toolAcc.set(tc.index, slot);
          }
          if (chunk?.choices?.[0]?.finish_reason) {
            finishReason = chunk.choices[0].finish_reason;
          }
        }
      },
      this.policy,
      {
        isRetryable: err => !delivered && classifyProviderError(err, req.signal) === 'transient',
        onRetry: (attempt, delayMs, err) =>
          console.warn(`[LLM/openai-compat] 流式瞬时错误，${delayMs}ms 后第 ${attempt} 次重试: ${describeError(err)}`),
        signal: req.signal, // 终审 P3：退避可被打断（此前 signal 机制是死代码）
      }
    );
    // 流结束：放行尾部普通文本残留；疑似标记残留丢弃（完整内容在 full，归一化已处理）
    const tailCut = (() => {
      const lt = pending.lastIndexOf('<');
      if (lt < 0) return pending.length;
      const tail = pending.slice(lt);
      return tail.startsWith('<｜') || tail.startsWith('<<') || tail.includes('DSML') ? lt : pending.length;
    })();
    if (tailCut > emitted) {
      delivered = true;
      try { onChunk(pending.slice(emitted, tailCut)); } catch { /* ignore */ }
    }
    pending = ''; emitted = 0;

    return normalizeDegradedToolCalls({
      content: full,
      toolCalls: [...toolAcc.entries()].map(([, t]) => ({
        id: t.id,
        name: t.name,
        input: safeParseJson(t.args),
      })),
      usage,
      stopReason: mapStopReason(finishReason),
    });
  }

  /** 请求参数构造（stream/complete 共用） */
  // buildParams 已删除（终审 P3）：REG-01 温床 — 参数构造统一在 complete/stream 内联，改参数时两处对照（REGRESSIONS.md REG-01 防回归清单）

  /** 消息映射：system 合并前置；assistant 携带 tool_calls；tool → role:'tool' + tool_call_id */
  private toOpenAIMessages(req: ChatRequest): any[] {
    const out: any[] = [];
    if (req.system) out.push({ role: 'system', content: req.system });

    for (const m of req.messages) {
      if (m.role === 'system') {
        out.push({ role: 'system', content: m.content });
      } else if (m.role === 'assistant' && m.toolCalls?.length) {
        out.push({
          role: 'assistant',
          content: m.content || null,
          tool_calls: m.toolCalls.map(tc => ({
            id: tc.id,
            type: 'function',
            function: { name: tc.name, arguments: JSON.stringify(tc.input) },
          })),
        });
      } else if (m.role === 'tool') {
        out.push({ role: 'tool', tool_call_id: m.toolCallId, content: m.content });
        // 工具结果里的图片：兼容端点的 tool 消息只能是字符串，图片紧跟一条 user 消息送出去
        if (m.images?.length) out.push({ role: 'user', content: imageContentParts(m) });
      } else {
        out.push({ role: m.role, content: m.images?.length ? imageContentParts(m) : m.content });
      }
    }
    return out;
  }

  private call<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    return withRetry(fn, this.policy, {
      isRetryable: err => classifyProviderError(err, signal) === 'transient',
      onRetry: (attempt, delayMs, err) =>
        console.warn(`[LLM/openai-compat] 瞬时错误，${delayMs}ms 后第 ${attempt} 次重试: ${describeError(err)}`),
    });
  }
}

function mapStopReason(finish: string | undefined | null): StopReason {
  if (finish === 'tool_calls' || finish === 'function_call') return 'tool_use';
  if (finish === 'length') return 'max_tokens';
  if (finish === 'stop' || !finish) return 'end';
  return 'other';
}

/**
 * 退化归一化：无标准 tool_calls 但 content 含 DSML 文本型调用 → 解析转正。
 * 标记 response.degraded 供上层告警（loop 会发事件，UI 可见）。
 */
function normalizeDegradedToolCalls(result: ChatResponse): ChatResponse {
  if (result.toolCalls.length > 0 || !result.content) return result;
  const parsed = parseDsmlToolCalls(result.content);
  if (!parsed) return result;
  console.warn(`[LLM/openai-compat] 检测到 DSML 文本型工具调用（${parsed.toolCalls.length} 个），已解析转正`);
  return {
    ...result,
    content: parsed.remaining,
    toolCalls: parsed.toolCalls,
    stopReason: 'tool_use',
    degraded: true,
  };
}

function safeParseJson(raw: string | undefined): Record<string, any> {
  if (!raw) return {};
  try {
    const v = JSON.parse(raw);
    return typeof v === 'object' && v !== null ? v : { value: v };
  } catch {
    return { _raw: raw };
  }
}
