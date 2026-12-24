import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const tmp = mkdtempSync(join(tmpdir(), 'coral-facade-'));
// 隔离真实库 + 加速（facade 层不做重试，重试在 provider 内部，见 providers/__tests__）
process.env.DATABASE_PATH = join(tmp, 'llm.db');
process.env.LLM_RETRY_BASE_DELAY_MS = '5';
process.env.LLM_MAX_RETRIES = '2';

const { llmClient } = await import('../../services/llm-client.js');
const { closeDb } = await import('../../store/index.js');
const { withRetry } = await import('../../providers/retry.js');

afterAll(() => {
  closeDb();
  rmSync(tmp, { recursive: true, force: true });
});

/** 替换 llmClient 内部的 provider（M1-1 起 facade 持有 provider，重试已在 provider 层发生） */
function stubProvider(handler: () => Promise<any>): { attempts: () => number } {
  let attempts = 0;
  (llmClient as any).provider = {
    id: 'openai-compat',
    complete: async () => { attempts++; return handler(); },
    stream: async () => { attempts++; return handler(); },
  };
  return { attempts: () => attempts };
}

function httpError(status: number, message: string): Error & { status: number } {
  const e = new Error(message) as Error & { status: number };
  e.status = status;
  return e;
}

describe('LLMClient facade — 错误归一化（M1-1：重试已下沉 provider 层）', () => {
  it('provider 成功 → complete 返回内容与 token 合计', async () => {
    const stub = stubProvider(async () => ({
      content: 'hello', toolCalls: [],
      usage: { inputTokens: 7, outputTokens: 3 }, stopReason: 'end',
    }));
    const r = await llmClient.complete([{ role: 'user', content: 'hi' }]);
    expect(r.content).toBe('hello');
    expect(r.tokensUsed).toBe(10);
    expect(stub.attempts()).toBe(1);
  });

  it('429（provider 已重试耗尽后上抛）→ 原样抛出，绝不 mock', async () => {
    stubProvider(async () => { throw httpError(429, 'rate limited'); });
    await expect(llmClient.complete([{ role: 'user', content: 'hi' }])).rejects.toThrow('rate limited');
  });

  it('402 配额 → 友好报错（指向设置页）', async () => {
    stubProvider(async () => { throw httpError(402, 'insufficient balance'); });
    await expect(llmClient.complete([{ role: 'user', content: 'hi' }])).rejects.toThrow(/配额不足.*设置/u);
  });

  it('取消信号 → AbortError', async () => {
    stubProvider(async () => { throw new Error('should not matter'); });
    const c = new AbortController();
    c.abort();
    await expect(
      llmClient.complete([{ role: 'user', content: 'hi' }], { signal: c.signal })
    ).rejects.toThrow();
  });

  it('chat()：完整能力透传（工具调用 / usage / stopReason 原样返回）', async () => {
    stubProvider(async () => ({
      content: '',
      toolCalls: [{ id: 'c1', name: 'fs_list', input: { path: '.' } }],
      usage: { inputTokens: 5, outputTokens: 2 },
      stopReason: 'tool_use',
    }));
    const r = await llmClient.chat({ messages: [{ role: 'user', content: 'list' }] });
    expect(r.stopReason).toBe('tool_use');
    expect(r.toolCalls[0].name).toBe('fs_list');
    expect(r.usage).toEqual({ inputTokens: 5, outputTokens: 2 });
  });

  it('completeStream：流式路径透传 provider.stream 并转 CompleteResult', async () => {
    stubProvider(async () => ({
      content: 'streamed', toolCalls: [],
      usage: { inputTokens: 4, outputTokens: 6 }, stopReason: 'end',
    }));
    const r = await llmClient.completeStream([{ role: 'user', content: 'hi' }], () => {});
    expect(r.content).toBe('streamed');
    expect(r.tokensUsed).toBe(10);
  });
});

// ─── 限流（429）：读"何时恢复"，只观测、不改重试节奏 ─────────────────────────

describe('LLMClient facade — 限流时把服务端说的恢复时间带出来', () => {
  const req = { messages: [{ role: 'user' as const, content: 'hi' }] };

  it('重试耗尽后抛出的 429：错误信息后面补一句"约多久恢复"；读不出来就明说没说明；不是 429 不补；同一个错误只补一次', async () => {
    const withHeader = Object.assign(httpError(429, 'rate limited'), { headers: { 'retry-after': '30' } });
    stubProvider(async () => { throw withHeader; });
    await expect(llmClient.chatStream(req, () => {})).rejects.toThrow(/^rate limited（模型服务限流：约 30 秒后恢复）$/);
    await expect(llmClient.chatStream(req, () => {})).rejects.toThrow(/^rate limited（模型服务限流：约 30 秒后恢复）$/);   // 第二次不长
    expect(withHeader.message.match(/模型服务限流/g)).toHaveLength(1);

    stubProvider(async () => { throw httpError(429, 'rate limited'); });
    await expect(llmClient.chatStream(req, () => {})).rejects.toThrow(/^rate limited（模型服务限流：服务端没有说明何时恢复）$/);
    await expect(llmClient.chat(req)).rejects.toThrow(/^rate limited（模型服务限流：服务端没有说明何时恢复）$/);

    stubProvider(async () => { throw httpError(503, 'unavailable'); });
    await expect(llmClient.chatStream(req, () => {})).rejects.toThrow(/^unavailable$/);
  });

  it('chatStream 的第四个参数是限流观察者：provider 内部每次因 429 重试都会收到；不传时照常跑完', async () => {
    const policy = { maxRetries: 3, baseDelayMs: 1, maxDelayMs: 2 };
    const rateLimitedTwice = () => {
      let k = 0;
      return (_req: any, onDelta: (d: string) => void) => withRetry(async () => {
        k++;
        if (k <= 2) throw Object.assign(httpError(429, 'rate limited'), { headers: { 'retry-after': '9' } });
        onDelta('o');
        return { content: 'ok', toolCalls: [], usage: { inputTokens: 1, outputTokens: 1 }, stopReason: 'end' };
      }, policy);
    };
    const seen: Array<{ attempt: number; retryAfterMs: number; delayMs: number }> = [];
    (llmClient as any).provider = { id: 'openai-compat', stream: rateLimitedTwice(), complete: rateLimitedTwice() };
    const r = await llmClient.chatStream(req, () => {}, undefined, (info: typeof seen[number]) => { seen.push(info); });
    // 前提：任务没有因为限流失败
    expect(r.content).toBe('ok');
    expect(seen.map(s => [s.attempt, s.retryAfterMs])).toEqual([[1, 9000], [2, 9000]]);
    expect(seen.every(s => s.delayMs <= policy.maxDelayMs)).toBe(true);

    (llmClient as any).provider = { id: 'openai-compat', stream: rateLimitedTwice(), complete: rateLimitedTwice() };
    expect((await llmClient.chatStream(req, () => {})).content).toBe('ok');
  });
});
