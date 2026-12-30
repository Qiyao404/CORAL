import { describe, it, expect } from 'vitest';
import { createProvider } from '../providers/index.js';
import type { ChatProvider, RetryPolicy } from '../providers/index.js';

/**
 * live · 真实模型端点（A11）。只回答一个问题：现在配的这个端点，用正式的 provider 代码打得通吗？
 * 凭据从环境变量来（与正式运行同一组名字）；缺任何一个都整组跳过——不猜、不读库、不写库。
 * 每条用例都是一次真实调用，所以每条都尽量小（十几个 token 的请求）。
 */

const baseUrl = process.env.LLM_BASE_URL;
const apiKey = process.env.LLM_API_KEY;
const model = process.env.LLM_MODEL;
const providerId = (process.env.LLM_PROVIDER ?? 'openai-compat') as 'openai-compat' | 'anthropic';
const caCert = process.env.LLM_CA_CERT_PEM || null;

const ready = Boolean(baseUrl && apiKey && model);
const policy: RetryPolicy = { maxRetries: 0, baseDelayMs: 0, maxDelayMs: 0 }; // live 不重试：要看的就是第一次的结果

function live(): ChatProvider {
  return createProvider({ provider: providerId, baseUrl: baseUrl!, apiKey: apiKey!, model: model!, caCert }, policy);
}

describe.skipIf(!ready)('live · 真实模型端点（设了 LLM_BASE_URL / LLM_API_KEY / LLM_MODEL 才跑）', () => {
  it('非流式：有回答、有用量', async () => {
    const res = await live().complete({
      messages: [{ role: 'user', content: '只回复一个字：好' }],
      maxTokens: 32,
      signal: AbortSignal.timeout(60_000),
    });
    expect(res.content.trim().length).toBeGreaterThan(0);
    expect(res.usage.inputTokens).toBeGreaterThan(0);
    expect(res.usage.outputTokens).toBeGreaterThan(0);
  });

  it('流式：分片到达、拼起来与非空正文一致', async () => {
    const deltas: string[] = [];
    // 输出额度要给够：推理模型的思考过程也计入 maxTokens（第一次跑给了 64，全花在思考上、正文一个字没出来）
    const res = await live().stream(
      { messages: [{ role: 'user', content: '从 1 数到 5，用逗号隔开。' }], maxTokens: 2048, signal: AbortSignal.timeout(60_000) },
      (d: string) => deltas.push(d),
    );
    expect(res.content.trim().length).toBeGreaterThan(0);
    expect(deltas.length).toBeGreaterThan(0);
    expect(deltas.join('').replace(/\s/g, '')).toContain(res.content.replace(/\s/g, '').slice(0, Math.min(4, res.content.replace(/\s/g, '').length)));
    expect(res.content).toMatch(/1/);
  });
});

describe('live · 装配（不需要凭据）', () => {
  it('没凭据时上面那组是"跳过"而不是"红"：ready 只在三样都有时为真', () => {
    expect(typeof ready).toBe('boolean');
    if (!baseUrl || !apiKey || !model) expect(ready).toBe(false);
  });
});
