import { describe, it, expect } from 'vitest';
import { OpenAICompatProvider } from '../openai-compat.js';
import { AnthropicProvider } from '../anthropic.js';
import type { ChatImageRef, ChatMessage, ProviderConfig } from '../types.js';

/**
 * 工具结果里的图片怎么送给模型（2027-01-02，视觉模型通道）。
 * 内部消息的 images 字段只带"证据库引用 + 发送前补上的 data URL"：
 *  · 兼容端点的 tool 消息只能是字符串 → 图片紧跟一条 user 消息（文字说明 + image_url）
 *  · anthropic 的 tool_result 可以放块数组 → 文字 + image 块（base64 与媒体类型分开给）
 *  · 引用找不到（证据记录没了）→ 不悄悄丢掉，按文字说明这张图没附上
 */
const POLICY = { maxRetries: 0, baseDelayMs: 1, maxDelayMs: 2 };
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==';
const img = (over: Partial<ChatImageRef> = {}): ChatImageRef =>
  ({ runId: 'run-1', evidenceId: 'ev-1', name: 'shot.png', mimeType: 'image/png', bytes: 16, dataUrl: PNG, ...over });
const history = (images: ChatImageRef[]): ChatMessage[] => [
  { role: 'user', content: '这张截图里写了什么' },
  { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'file_read', input: { path: 'shot.png' } }] },
  { role: 'tool', toolCallId: 'c1', toolName: 'file_read', content: '{"kind":"image","attached":true}', images },
];

describe('图片送给模型 — OpenAI 兼容端点', () => {
  const stub = () => {
    const calls: any[] = [];
    return { calls, chat: { completions: { create: async (params: any) => { calls.push(params); return { choices: [{ message: { content: '看到了' }, finish_reason: 'stop' }], usage: {} }; } } } };
  };
  const provider = (clientOverride: any) =>
    new OpenAICompatProvider({ provider: 'openai-compat', baseUrl: '', apiKey: 'test', model: 'unit-model', clientOverride } as ProviderConfig, POLICY);

  it('工具结果带图片：tool 消息照旧是字符串，图片紧跟一条 user 消息（说明文字在前、image_url 在后）', async () => {
    const s = stub();
    await provider(s).complete({ messages: history([img({})]) });
    expect(s.calls).toHaveLength(1); // 前提：请求真的发出去了
    const out = s.calls[0].messages;
    expect(out[0]).toEqual({ role: 'user', content: '这张截图里写了什么' });
    expect(out[1]).toMatchObject({ role: 'assistant' });
    expect(out[2]).toEqual({ role: 'tool', tool_call_id: 'c1', content: '{"kind":"image","attached":true}' });
    expect(out[3].role).toBe('user');
    expect(out[3].content[0].type).toBe('text');
    expect(out[3].content[0].text).toContain('shot.png');
    expect(out[3].content[0].text).toContain('file_read');
    expect(out[3].content[1]).toEqual({ type: 'image_url', image_url: { url: PNG } });
    expect(out).toHaveLength(4);
  });

  it('证据记录找不到了：不悄悄丢掉，按文字说明这张图没附上；也不发空图片块', async () => {
    const s = stub();
    await provider(s).complete({ messages: history([img({ dataUrl: undefined })]) });
    const last = s.calls[0].messages.at(-1);
    expect(last.role).toBe('user');
    expect(last.content).toHaveLength(1); // 只剩说明文字
    expect(last.content[0].text).toContain('没有附上');
    expect(last.content[0].text).toContain('shot.png');
  });

  it('没有图片的消息：content 还是字符串，不多出任何消息', async () => {
    const s = stub();
    await provider(s).complete({ messages: [history([])[0], history([])[1], { ...history([])[2], images: undefined }] });
    expect(s.calls[0].messages).toHaveLength(3);
    expect(s.calls[0].messages[2]).toEqual({ role: 'tool', tool_call_id: 'c1', content: '{"kind":"image","attached":true}' });
    expect(s.calls[0].messages.every((m: any) => typeof m.content === 'string' || m.role === 'assistant')).toBe(true);
  });
});

describe('图片送给模型 — anthropic', () => {
  const stub = () => {
    const calls: any[] = [];
    return { calls, messages: { create: async (params: any) => { calls.push(params); return { content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }; } } };
  };
  const provider = (clientOverride: any) =>
    new AnthropicProvider({ provider: 'anthropic', baseUrl: '', apiKey: 'test', model: 'unit-model', clientOverride } as ProviderConfig, POLICY);

  it('工具结果带图片：tool_result 的 content 是块数组——文字 + image 块（base64 和媒体类型分开给）', async () => {
    const s = stub();
    await provider(s).complete({ messages: history([img({})]) });
    expect(s.calls).toHaveLength(1);
    const toolResult = s.calls[0].messages.flatMap((m: any) => m.content).find((b: any) => b.type === 'tool_result');
    expect(toolResult.tool_use_id).toBe('c1');
    expect(toolResult.content[0]).toEqual({ type: 'text', text: '{"kind":"image","attached":true}' });
    expect(toolResult.content[1]).toEqual({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG.split(',')[1] } });
    expect(toolResult.content).toHaveLength(2);
  });

  it('没有图片的工具结果：content 还是字符串（和以前一样）', async () => {
    const s = stub();
    await provider(s).complete({ messages: [{ ...history([])[2], images: undefined }] });
    const toolResult = s.calls[0].messages.flatMap((m: any) => m.content).find((b: any) => b.type === 'tool_result');
    expect(toolResult.content).toBe('{"kind":"image","attached":true}');
  });
});
