import { describe, it, expect, afterAll } from 'vitest';
import { existsSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { AgentLoop, type AgentLoopOptions, type LoopEvent } from '../agent-loop.js';
import { EvidenceStore } from '../evidence.js';
import type { ChatRequest, ChatResponse } from '../../providers/types.js';
import type { Tool, ToolContext, ToolImage } from '../../tools/types.js';

/**
 * 视觉模型通道在循环里的那段（2026-01-02）：
 *  · 工具结果的 images 不进上下文文本——存进证据库，消息里只留引用（检查点小、内容能从证据记录重建）
 *  · 发给模型之前把引用换成 data URL；这个 run 里端点拒绝过图片时工具拿到的 modelSupportsImages = false，图片不存不附
 *  · 端点拒绝图片（配置开了、模型其实不看图）：记下来，这一步起改按文字重发，后面的调用也不再附图
 */
class ScriptedLLM {
  calls: ChatRequest[] = [];
  constructor(private script: Array<Partial<ChatResponse> | Error>) {}
  async chat(req: ChatRequest): Promise<ChatResponse> {
    this.calls.push(req);
    const item = this.script[this.calls.length - 1];
    if (item instanceof Error) throw item;
    return { content: item.content ?? '', toolCalls: item.toolCalls ?? [], usage: item.usage ?? { inputTokens: 10, outputTokens: 5 }, stopReason: item.stopReason ?? 'end' };
  }
}
const httpError = (status: number, message: string) => Object.assign(new Error(message), { status });
const toolUse = (name: string) => ({ stopReason: 'tool_use', content: '', toolCalls: [{ id: `c-${name}-${Math.random().toString(36).slice(2, 6)}`, name, input: { path: 'a.png' } }] });

const B64 = 'iVBORw0KGgoAAAANSUhEUg=='; // 假装是一张 PNG 的 base64
function pictureTool(seen: (ctx: ToolContext) => void, images?: ToolImage[]): Tool {
  return {
    name: 'file_read', description: 'test', inputSchema: { type: 'object' }, source: 'builtin', permission: 'auto',
    invoke: async (_input: any, ctx) => { seen(ctx); return { ok: true, data: { kind: 'image', attached: true }, ...(images ? { images } : {}) }; },
  };
}

function harness(llm: ScriptedLLM, tools: Tool[], store: EvidenceStore) {
  const events: LoopEvent[] = [];
  const checkpoints: Array<{ state: any }> = [];
  const options: AgentLoopOptions = {
    runId: 'run-img', agentId: 'agent-t', goal: '看图', tools,
    budget: { maxSteps: 8, maxTokens: 1_000_000 }, signal: new AbortController().signal,
    onEvent: e => events.push(e), saveCheckpoint: cp => checkpoints.push(cp), evidenceStore: store,
  };
  return { loop: new AgentLoop(llm, options), events, checkpoints };
}

const IMG: ToolImage[] = [{ name: 'a.png', mimeType: 'image/png', dataBase64: B64 }];

describe('agent loop — 工具结果里的图片', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'coral-loop-images-'));
  const store = (name: string) => new EvidenceStore(join(tmp, name));
  afterAll(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }));

  it('模型看图：图片进证据库、消息里只留引用、下一次请求补上 data URL、检查点里没有图片数据', async () => {
    const llm = new ScriptedLLM([toolUse('file_read'), { stopReason: 'end', content: '图里写着你好' }]);
    const seen: ToolContext[] = [];
    const name = 'attach';
    const { loop, events, checkpoints } = harness(llm, [pictureTool(seen.push.bind(seen), IMG)], store(name));
    const r = await loop.run();
    expect(r.status).toBe('completed');
    expect(llm.calls).toHaveLength(2); // 前提：模型真的被调了两次（工具前、工具后）
    expect(seen[0].modelSupportsImages).toBe(true); // 前提：工具被告知现在能附图

    const toolMsg = llm.calls[1].messages.at(-1)!;
    expect(toolMsg.role).toBe('tool');
    expect(toolMsg.content).toBe('{"kind":"image","attached":true}'); // 图片数据不进上下文文本
    expect(toolMsg.images).toHaveLength(1);
    const ref = toolMsg.images![0];
    expect(ref).toMatchObject({ runId: 'run-img', name: 'a.png', mimeType: 'image/png', bytes: Math.floor(B64.length * 3 / 4) });
    expect(ref.evidenceId).toMatch(/^ev-/);
    expect(ref.dataUrl).toBe(`data:image/png;base64,${B64}`); // 发给模型时补上了
    expect(existsSync(join(tmp, name, 'evidence', 'run-img', `${ref.evidenceId}.json`))).toBe(true); // 前提：证据记录真的落了盘

    const types = events.map(e => e.type);
    expect(types).toContain('tool.images_attached');
    const attached = events.find(e => e.type === 'tool.images_attached')!.payload as any;
    expect(attached.images[0]).toMatchObject({ name: 'a.png', evidenceId: ref.evidenceId, runId: 'run-img' });
    expect(JSON.stringify(attached)).not.toContain(B64); // 事件里也不带图片数据

    const saved = JSON.stringify(checkpoints.at(-1)!.state.messages);
    expect(saved).toContain(ref.evidenceId); // 检查点记的是引用
    expect(saved).not.toContain(B64);        // 不是图片本身
  });

  it('循环不依赖模型客户端上的任何开关方法：图片功能常开，老桩照样存、照样附', async () => {
    const script = [toolUse('file_read'), { stopReason: 'end', content: '看到了' }];
    const bare = {
      calls: [] as ChatRequest[],
      chat: async (req: ChatRequest) => {
        bare.calls.push(req);
        const item = script[bare.calls.length - 1];
        return { content: item.content ?? '', toolCalls: item.toolCalls ?? [], usage: { inputTokens: 1, outputTokens: 1 }, stopReason: item.stopReason ?? 'end' } as ChatResponse;
      },
    };
    const seen: ToolContext[] = [];
    const { loop, events } = harness(bare as any, [pictureTool(seen.push.bind(seen), IMG)], store('bare'));
    await loop.run();
    expect(bare.calls).toHaveLength(2); // 前提：工具真的被调用了
    expect(bare.calls[1].messages.at(-1)!.images?.[0]?.dataUrl).toContain('base64');
    expect(events.map(e => e.type)).toContain('tool.images_attached');
  });

  it('端点拒绝图片（配置开了、模型其实不看图）：这一步改按文字重发，记一条事件，之后的调用不再附图', async () => {
    const name = 'rejected';
    const llm = new ScriptedLLM([toolUse('file_read'), httpError(400, 'image_url is not supported by this model'), toolUse('file_read'), { stopReason: 'end', content: '好的' }]);
    const seen: ToolContext[] = [];
    const { loop, events } = harness(llm, [pictureTool(seen.push.bind(seen), IMG)], store(name));
    const r = await loop.run();
    expect(r.status).toBe('completed');
    expect(llm.calls).toHaveLength(4); // 工具前 → 带图被拒 → 去图重发 → 第二次工具 → 收尾
    expect(llm.calls[1].messages.at(-1)!.images?.[0]?.dataUrl).toContain('base64'); // 前提：第二次请求确实带了图
    const retried = JSON.stringify(llm.calls[2].messages);
    expect(retried).not.toContain('base64');
    expect(retried).toContain('模型端点拒绝了图片输入'); // 模型被告知图没附上
    expect(events.map(e => e.type)).toContain('loop.images_rejected');
    expect(seen.map(c => c.modelSupportsImages)).toEqual([true, false]); // 之后的调用按不看图处理
    expect(llm.calls[3].messages.at(-1)!.images).toBeUndefined();
  });

  it('不是图片引起的 4xx（比如密钥不对）：不当成拒绝图片，不重发', async () => {
    const name = 'other4xx';
    const llm = new ScriptedLLM([toolUse('file_read'), httpError(401, 'unauthorized'), { stopReason: 'end', content: 'x' }]);
    const seen: ToolContext[] = [];
    const { loop, events } = harness(llm, [pictureTool(seen.push.bind(seen), IMG)], store(name));
    await loop.run();
    expect(llm.calls).toHaveLength(2);
    expect(events.map(e => e.type)).not.toContain('loop.images_rejected');
  });
});
