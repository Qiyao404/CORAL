import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { ChatRequest, ChatResponse } from '../../providers/types.js';
import type { Tool } from '../../tools/types.js';
import { toolOk } from '../../tools/types.js';

/**
 * D3 · 结构化卡片的纯文本兜底（2026-12-30）
 *
 * 反问卡、审批卡的事件载荷里多了一段服务端生成的 text：一句话说清在等什么、有哪些选项、怎么回。
 * 网页端照旧渲染卡片；没有卡片界面的消费者（实时流、SDK、聊天端）直接显示这一段，不再是"乱码或空白"。
 * text 只用于展示；怎么作答仍以结构化字段为准。
 */

const tmp = mkdtempSync(join(tmpdir(), 'coral-plain-card-'));
process.env.DATABASE_PATH = join(tmp, 'plain.db');
process.env.MEMORY_DIR = join(tmp, 'memory');
process.env.SKILLS_DIR = join(tmp, 'skills');
mkdirSync(process.env.MEMORY_DIR!, { recursive: true });
mkdirSync(process.env.SKILLS_DIR!, { recursive: true });

const { questionAsText, approvalAsText, summarizeInput, diffScale } = await import('../plain-text-fallback.js');
const { RunEngine } = await import('../run-engine.js');
const { RunStore } = await import('../../store/run-store.js');
const { RunEventStore } = await import('../../store/run-event-store.js');
const { CheckpointStore } = await import('../../store/checkpoint-store.js');
const { FilesystemSkillRegistry } = await import('../../skill-runtime/filesystem-registry.js');
const { SkillExecutor } = await import('../../skill-runtime/skill-executor.js');
const { closeDb } = await import('../../store/index.js');

let skillRegistry: InstanceType<typeof FilesystemSkillRegistry>;
let skillExecutor: InstanceType<typeof SkillExecutor>;
beforeAll(async () => {
  skillRegistry = new FilesystemSkillRegistry(process.env.SKILLS_DIR!);
  await skillRegistry.reloadAll();
  skillExecutor = new SkillExecutor(skillRegistry);
});
afterAll(() => {
  closeDb();
  rmSync(tmp, { recursive: true, force: true });
});

describe('纯函数', () => {
  it('反问：问什么、有哪些选项（标出推荐）、怎么回；没有选项时提示直接回复', () => {
    const text = questionAsText({
      question: '输出格式用哪种？',
      options: [{ label: 'Word 文档', description: '正式交付' }, { label: 'Markdown', recommended: true }],
      allowMultiple: false,
    });
    expect(text).toBe('【等你回答】输出格式用哪种？\n1. Word 文档 — 正式交付；2. Markdown（推荐）\n回复编号或直接说你的想法。');
    expect(questionAsText({ question: '范围？', options: [], allowMultiple: true })).toBe('【等你回答】范围？\n直接回复你的想法。');
    expect(questionAsText({ question: '范围？', options: [{ label: 'A' }, { label: 'B' }], allowMultiple: true })).toContain('回复编号（可多选）');
  });

  it('审批：哪个工具、带什么参数（过长的截断）、改动多大、在等什么', () => {
    const diff = '--- a/x.md\n+++ b/x.md\n@@ -1 +1 @@\n-old\n+new\n+more\n';
    const text = approvalAsText({ tool: 'fs_edit', input: { path: 'notes/x.md', old_text: 'a'.repeat(400), new_text: 'b' }, diff, workspace: '演示' });
    expect(text.split('\n')[0].startsWith('【等你批准】工具 fs_edit：path=notes/x.md，old_text=aaa')).toBe(true);
    expect(text.split('\n')[0].length).toBeLessThan(400);
    expect(text).toContain('改动：+2 行 / -1 行（工作区 演示）');
    expect(text).toContain('拒绝并说明理由');
    expect(approvalAsText({ tool: 'memory_review', input: { name: 'x.md' } })).not.toContain('改动：');
  });

  it('参数摘要与改动规模：换行压平、非字符串转 JSON、键太多只留 6 个', () => {
    expect(summarizeInput({ command: 'git\n  status', n: 3, ok: true, nil: null })).toBe('command=git status，n=3，ok=true，nil=null');
    const many = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`k${i}`, i]));
    expect(summarizeInput(many)).toBe('k0=0，k1=1，k2=2，k3=3，k4=4，k5=5，…（还有 3 项）');
    expect(diffScale('+++ b\n--- a\n+x\n-y\n+z\n')).toEqual({ added: 2, removed: 1 });
    expect(diffScale('only context')).toBeNull();
    expect(diffScale(null)).toBeNull();
  });
});

describe('真引擎发出来的事件带 text', () => {
  function makeLLM(script: Array<Partial<ChatResponse>>) {
    let n = 0;
    return {
      async chat(req: ChatRequest): Promise<ChatResponse> {
        const r = script[Math.min(n++, script.length - 1)] ?? {};
        return { content: r.content ?? '', toolCalls: r.toolCalls ?? [], usage: r.usage ?? { inputTokens: 10, outputTokens: 5 }, stopReason: r.stopReason ?? (r.toolCalls?.length ? 'tool_use' : 'end') } as ChatResponse;
      },
      async complete() { return { content: 's' }; },
      isDemoMode: () => false,
    };
  }
  const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
  async function until(cond: () => boolean, what: string, ms = 8000) {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (cond()) return; await sleep(15); }
    throw new Error(`等不到：${what}`);
  }

  it('审批卡：tool.approval_required 的 text 点名工具与参数（没有界面的消费者照着这段就能知道在等什么）', async () => {
    const risky: Tool = {
      name: 'mark_confirmed', description: '标记已确认', inputSchema: { type: 'object' }, source: 'builtin', permission: 'approval', alwaysConfirm: true,
      invoke: async (input: unknown) => toolOk({ marked: (input as any).name }),
    };
    const stores = { runStore: new RunStore(), eventStore: new RunEventStore(), checkpointStore: new CheckpointStore() };
    const engine = new RunEngine({ llm: makeLLM([{ toolCalls: [{ id: 'c1', name: 'mark_confirmed', input: { name: '笔记.md' } }] }, { content: 'done' }]), skillRegistry, skillExecutor, mcpTools: () => [risky], ...stores } as any);
    const { runId } = engine.startRun({ goal: '把笔记标成已确认' });
    await until(() => stores.runStore.get(runId)?.status === 'waiting_human', '进入等待审批');
    const ev = stores.eventStore.listByRun(runId, 0, 500).find(e => e.type === 'tool.approval_required');
    expect(ev?.payload.text).toBe('【等你批准】工具 mark_confirmed：name=笔记.md\n批准后才会执行；也可以拒绝并说明理由。');
    // 结构化字段照旧在：怎么作答仍以它们为准
    expect(ev?.payload).toMatchObject({ tool: 'mark_confirmed', input: { name: '笔记.md' }, alwaysConfirm: true });
    expect(typeof ev?.payload.approvalId).toBe('string');
    engine.cancelRun(runId);
    await until(() => stores.runStore.get(runId)?.status === 'cancelled', '收尾');
  });

  it('反问卡：question.asked 的 text 列出选项并标出推荐', async () => {
    const stores = { runStore: new RunStore(), eventStore: new RunEventStore(), checkpointStore: new CheckpointStore() };
    const engine = new RunEngine({ llm: makeLLM([{ toolCalls: [{ id: 'q1', name: 'ask_user', input: { question: '要几首？', options: [{ label: '5 首左右·短评', recommended: true }, { label: '20 首·长评' }] } }] }, { content: 'done' }]), skillRegistry, skillExecutor, ...stores } as any);
    const { runId } = engine.startRun({ goal: '做歌单' });
    await until(() => stores.runStore.get(runId)?.status === 'waiting_human', '进入等待回答');
    const ev = stores.eventStore.listByRun(runId, 0, 500).find(e => e.type === 'question.asked');
    expect(ev?.payload.text).toBe('【等你回答】要几首？\n1. 5 首左右·短评（推荐）；2. 20 首·长评\n回复编号或直接说你的想法。');
    expect(Array.isArray(ev?.payload.options)).toBe(true);
    engine.answerQuestion(runId, ev!.payload.questionId, { choice: [0] });
    await until(() => ['completed', 'failed', 'cancelled'].includes(stores.runStore.get(runId)?.status ?? ''), '收尾');
  });
});
