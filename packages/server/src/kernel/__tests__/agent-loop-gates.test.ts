import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, existsSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { AgentLoop, type AgentLoopOptions, type LoopEvent } from '../agent-loop.js';
import { EvidenceStore } from '../evidence.js';
import type { ChatRequest, ChatResponse } from '../../providers/types.js';
import type { Tool } from '../../tools/types.js';

/** 脚本化 LLM（与 agent-loop.test.ts 同款） */
class ScriptedLLM {
  calls: ChatRequest[] = [];
  constructor(private script: Array<Partial<ChatResponse> | Error>) {}
  async chat(req: ChatRequest): Promise<ChatResponse> {
    this.calls.push(req);
    const item = this.script[this.calls.length - 1];
    if (item instanceof Error) throw item;
    return {
      content: item.content ?? '',
      toolCalls: item.toolCalls ?? [],
      usage: item.usage ?? { inputTokens: 100, outputTokens: 50 },
      stopReason: item.stopReason ?? 'end',
    };
  }
}

const toolCall = (id: string, name: string, input: any = {}) => ({ id, name, input });

let tmpDir: string;
beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'coral-gates-'));
});
afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

function harness(over: {
  llm: ScriptedLLM;
  tools: Tool[];
  workspaceDir?: string;
  evidenceStore?: EvidenceStore;
  summarize?: (t: string) => Promise<string>;
  maxTotalChars?: number;
  keepRecent?: number;
  budget?: Partial<AgentLoopOptions['budget']>;
}) {
  const events: LoopEvent[] = [];
  const options: AgentLoopOptions = {
    runId: 'run-g',
    agentId: 'main',
    goal: '测试目标',
    tools: over.tools,
    budget: { maxSteps: 12, maxTokens: 10_000_000, ...over.budget },
    signal: new AbortController().signal,
    onEvent: e => events.push(e),
    workspaceDir: over.workspaceDir,
    evidenceStore: over.evidenceStore,
    summarize: over.summarize,
    maxTotalChars: over.maxTotalChars,
    keepRecent: over.keepRecent,
  };
  return { loop: new AgentLoop(over.llm, options), events };
}

/** fs 读写桩（带效果声明 — 事实门据此设门） */
function fsStubs() {
  const readTool: Tool = {
    name: 'fs_read',
    description: '',
    inputSchema: { type: 'object' },
    source: 'builtin',
    permission: 'auto',
    effects: { idempotent: true },
    invoke: async (input: any) => ({ ok: true, data: { path: input.path, content: `content of ${input.path}` } }),
  };
  const listTool: Tool = {
    name: 'fs_list',
    description: '',
    inputSchema: { type: 'object' },
    source: 'builtin',
    permission: 'auto',
    effects: { idempotent: true },
    invoke: async () => ({ ok: true, data: { path: '.', entries: [{ path: 'a.md', type: 'file' }] } }),
  };
  const editTool: Tool = {
    name: 'fs_edit',
    description: '',
    inputSchema: { type: 'object' },
    source: 'builtin',
    permission: 'auto',
    effects: { writesFilesystem: true },
    invoke: async (input: any) => ({ ok: true, data: { path: input.path, replaced: true } }),
  };
  return { readTool, listTool, editTool };
}

describe('AgentLoop × 事实门 — 盲改被拦，调查后放行', () => {
  it('未读过直接 fs_edit → FACTS_REQUIRED + 事件；读过重试 → 执行成功', async () => {
    writeFileSync(join(tmpDir, 'a.md'), 'hello', 'utf-8');
    const { readTool, editTool } = fsStubs();
    const llm = new ScriptedLLM([
      { stopReason: 'tool_use', toolCalls: [toolCall('c1', 'fs_edit', { path: 'a.md', old_text: 'h', new_text: 'H' })], content: '' },
      { stopReason: 'tool_use', toolCalls: [toolCall('c2', 'fs_read', { path: 'a.md' })], content: '先读文件确认现状' },
      { stopReason: 'tool_use', toolCalls: [toolCall('c3', 'fs_edit', { path: 'a.md', old_text: 'h', new_text: 'H' })], content: '' },
      { stopReason: 'end', content: '已完成修改' },
    ]);
    const { loop, events } = harness({ llm, tools: [readTool, editTool], workspaceDir: tmpDir });
    const r = await loop.run();

    expect(r.status).toBe('completed');
    const toolMsgs = r.messages.filter(m => m.role === 'tool');
    // 第一次 edit 被事实门拒绝（可重试错误）
    expect(JSON.parse(toolMsgs[0].content).error.code).toBe('FACTS_REQUIRED');
    // 调查（fs_read）成功
    expect(JSON.parse(toolMsgs[1].content).path).toBe('a.md');
    // 重试 edit 放行执行
    expect(JSON.parse(toolMsgs[2].content).replaced).toBe(true);
    // 事件可复核
    const gateEvents = events.filter(e => e.type === 'tool.fact_gate');
    expect(gateEvents.some(e => (e.payload as any).decision === 'deny')).toBe(true);
  });

  it('覆盖已有文件没读过 → 拦截；fs_read 之后放行（新建文件不设门）', async () => {
    writeFileSync(join(tmpDir, 'b.md'), 'old', 'utf-8');
    const { readTool, listTool, editTool } = fsStubs();
    const writeTool: Tool = {
      ...editTool,
      name: 'fs_write',
      invoke: async (input: any) => ({ ok: true, data: { path: input.path, created: false } }),
    };
    const llm = new ScriptedLLM([
      { stopReason: 'tool_use', toolCalls: [toolCall('c1', 'fs_write', { path: 'b.md', content: 'new' })], content: '' },
      { stopReason: 'tool_use', toolCalls: [toolCall('c2', 'fs_read', { path: 'b.md' })], content: '' },
      { stopReason: 'tool_use', toolCalls: [toolCall('c3', 'fs_write', { path: 'b.md', content: 'new' })], content: '' },
      { stopReason: 'end', content: 'done' },
    ]);
    const { loop, events } = harness({ llm, tools: [listTool, readTool, writeTool], workspaceDir: tmpDir });
    const r = await loop.run();

    const toolMsgs = r.messages.filter(m => m.role === 'tool');
    expect(JSON.parse(toolMsgs[0].content).error.code).toBe('FACTS_REQUIRED');
    expect(JSON.parse(toolMsgs[2].content).created).toBe(false);
    expect(events.some(e => e.type === 'tool.fact_gate')).toBe(true);
  });

  it('种子历史里的读取也算数（fork/续接不误伤）', async () => {
    writeFileSync(join(tmpDir, 'a.md'), 'hello', 'utf-8');
    const { readTool, editTool } = fsStubs();
    const llm = new ScriptedLLM([
      { stopReason: 'tool_use', toolCalls: [toolCall('c1', 'fs_edit', { path: 'a.md' })], content: '' },
      { stopReason: 'end', content: 'done' },
    ]);
    // 直接构造 options 注入 initialHistory（上一轮已读过 a.md）
    const events: LoopEvent[] = [];
    const loop = new AgentLoop(llm, {
      runId: 'r', agentId: 'main', goal: '继续修改',
      tools: [readTool, editTool],
      budget: { maxSteps: 5, maxTokens: 1e9 },
      signal: new AbortController().signal,
      onEvent: e => events.push(e),
      workspaceDir: tmpDir,
      initialHistory: [
        { role: 'assistant', content: '', toolCalls: [{ id: 'p1', name: 'fs_read', input: { path: 'a.md' } }] },
        { role: 'tool', toolCallId: 'p1', toolName: 'fs_read', content: JSON.stringify({ path: 'a.md', content: 'hello' }) },
      ],
    });
    const r = await loop.run();
    const editMsg = r.messages.filter(m => m.role === 'tool').at(-1)!;
    expect(JSON.parse(editMsg.content).replaced).toBe(true);
  });
});

describe('AgentLoop × 证据记录 — 大结果落盘，摘要入上下文', () => {
  it('超预算工具结果转为摘要+ID；evidence_read 可取回全文', async () => {
    const store = new EvidenceStore(join(tmpDir, 'data'));
    const bigTool: Tool = {
      name: 'big_fetch',
      description: '',
      inputSchema: { type: 'object' },
      source: 'builtin',
      permission: 'auto',
      effects: { accessesNetwork: true },
      maxResultSizeChars: 5000,
      invoke: async () => ({ ok: true, data: { blob: 'Z'.repeat(20_000) } }),
    };
    // evidence_read 桩（同名 — 验证模型侧可翻页取回）
    const readBack: Tool = {
      name: 'evidence_read',
      description: '',
      inputSchema: { type: 'object' },
      source: 'builtin',
      permission: 'auto',
      invoke: async (input: any, ctx: any) => {
        const r = store.read(ctx.runId, input.evidence_id, Number(input.offset) || 0, Number(input.limit) || 8000);
        return r ? { ok: true, data: { content: r.page, hasMore: r.hasMore } } : { ok: false, error: { code: 'NOT_FOUND', message: '', retryable: false } };
      },
    };
    const llm = new ScriptedLLM([
      { stopReason: 'tool_use', toolCalls: [toolCall('c1', 'big_fetch')], content: '' },
      { stopReason: 'end', content: 'done' },
    ]);
    const { loop, events } = harness({ llm, tools: [bigTool, readBack], evidenceStore: store });
    const r = await loop.run();

    const toolMsg = r.messages.find(m => m.role === 'tool')!;
    const parsed = JSON.parse(toolMsg.content);
    expect(parsed.evidenceId).toMatch(/^ev-/);
    expect(parsed.totalChars).toBeGreaterThan(19_000);
    expect(parsed.preview.length).toBeLessThan(2000);
    expect(events.some(e => e.type === 'tool.evidence_saved')).toBe(true);

    // 取回：按记录 ID 分页读（存档是完整 JSON 序列化，首页即含数据体）
    const back = store.read('run-g', parsed.evidenceId, 0, 8000)!;
    expect(back.page).toContain('Z'.repeat(100));
    expect(back.hasMore).toBe(true);
  });
});

describe('AgentLoop × 收工门 — 复杂任务的合理化话术被打回', () => {
  const writeStub = (): Tool => ({
    name: 'fs_write',
    description: '',
    inputSchema: { type: 'object' },
    source: 'builtin',
    permission: 'auto',
    effects: { writesFilesystem: true },
    invoke: async (input: any) => ({ ok: true, data: { path: input.path } }),
  });

  it('3 次写操作后交含话术的总结 → 话术打回一次；诚实重列不算话术，但还能做的要接着做完', async () => {
    const llm = new ScriptedLLM([
      { stopReason: 'tool_use', toolCalls: [toolCall('c1', 'fs_write', { path: 'a.md' })], content: '' },
      { stopReason: 'tool_use', toolCalls: [toolCall('c2', 'fs_write', { path: 'b.md' })], content: '' },
      { stopReason: 'tool_use', toolCalls: [toolCall('c3', 'fs_write', { path: 'c.md' })], content: '' },
      { stopReason: 'end', content: 'All done. The failing tests are a pre-existing issue, we will fix it later.' },
      // 诚实重列：不再含话术（收工门放过），但"建议下轮补充"是预算还够、现在就能做的事 → 续跑门打回
      { stopReason: 'end', content: '## 完成\n三个文件已写入。\n\n## 未完成事项\n- 边界测试未覆盖，建议下轮补充。' },
      { stopReason: 'tool_use', toolCalls: [toolCall('c4', 'fs_write', { path: 'edge.test.md' })], content: '' },
      { stopReason: 'end', content: '## 完成\n三个文件已写入，边界测试已补充。' },
    ]);
    const { loop, events } = harness({ llm, tools: [writeStub()], workspaceDir: tmpDir });
    const r = await loop.run();

    expect(r.status).toBe('completed');
    // 话术只打回一次；诚实重列没有再被当成话术
    expect(events.filter(e => e.type === 'loop.gate_rejected')).toHaveLength(1);
    expect(events.some(e => e.type === 'loop.gate_forced_pass')).toBe(false);
    // 续跑门打回一次，做完的答案才是最终答案
    expect(events.filter(e => e.type === 'loop.unfinished_rejected')).toHaveLength(1);
    expect(r.finalContent).toContain('边界测试已补充');
    expect(r.finalContent).not.toContain('未完成事项');
    // 两段打回的话都进入了下一轮上下文
    expect(llm.calls[4].messages.some(m => m.content?.includes('QUALITY GATE'))).toBe(true);
    expect(llm.calls[5].messages.some(m => m.content?.includes('UNFINISHED WORK'))).toBe(true);
  });

  it('连续 3 次话术 → 强制放行 + 告警事件（门防偷懒不防交付）', async () => {
    const rambling = 'Done. This is a pre-existing issue, we will fix it later.';
    const llm = new ScriptedLLM([
      { stopReason: 'tool_use', toolCalls: [toolCall('c1', 'fs_write', { path: 'a.md' })], content: '' },
      { stopReason: 'tool_use', toolCalls: [toolCall('c2', 'fs_write', { path: 'b.md' })], content: '' },
      { stopReason: 'tool_use', toolCalls: [toolCall('c3', 'fs_write', { path: 'c.md' })], content: '' },
      { stopReason: 'end', content: rambling },
      { stopReason: 'end', content: rambling },
      { stopReason: 'end', content: rambling },
    ]);
    const { loop, events } = harness({ llm, tools: [writeStub()], workspaceDir: tmpDir });
    const r = await loop.run();

    expect(r.status).toBe('completed');
    expect(r.finalContent).toContain('pre-existing');
    expect(events.filter(e => e.type === 'loop.gate_rejected')).toHaveLength(2);
    expect(events.some(e => e.type === 'loop.gate_forced_pass')).toBe(true);
  });

  it('轻任务（<3 写操作）不设门 — 话术也不打扰', async () => {
    const llm = new ScriptedLLM([
      { stopReason: 'tool_use', toolCalls: [toolCall('c1', 'fs_write', { path: 'a.md' })], content: '' },
      { stopReason: 'end', content: 'Done, will fix it later maybe.' },
    ]);
    const { loop, events } = harness({ llm, tools: [writeStub()], workspaceDir: tmpDir });
    const r = await loop.run();
    expect(r.status).toBe('completed');
    expect(events.some(e => e.type === 'loop.gate_rejected')).toBe(false);
  });
});

describe('AgentLoop × 压缩冷却阶梯 — 失败分级降级', () => {
  it('summarize 抛错 → 冷却计时 + 确定性摘要立即兜底，run 不受影响', async () => {
    const bigTool: Tool = {
      name: 'big',
      description: '',
      inputSchema: { type: 'object' },
      source: 'builtin',
      permission: 'auto',
      invoke: async () => ({ ok: true, data: { blob: 'Q'.repeat(50_000) } }),
    };
    const round = (n: string) => ({ stopReason: 'tool_use' as const, toolCalls: [toolCall(n, 'big')], content: '' });
    const llm = new ScriptedLLM([
      round('c1'), round('c2'), round('c3'), round('c4'), round('c5'),
      { stopReason: 'end', content: 'done' },
    ]);
    let summarizeCalls = 0;
    const { loop, events } = harness({
      llm,
      tools: [bigTool],
      maxTotalChars: 9_000,
      keepRecent: 2,
      summarize: async () => { summarizeCalls++; throw new Error('LLM 摘要不可用'); },
    });
    const r = await loop.run();

    expect(r.status).toBe('completed'); // 压缩故障绝不杀 run
    expect(summarizeCalls).toBeGreaterThanOrEqual(1);
    // 首次失败即冷却（60s 档）— 测试窗口内不再重试模型摘要
    expect(summarizeCalls).toBeLessThanOrEqual(2);
    const failed = events.filter(e => e.type === 'loop.compact_failed');
    expect(failed.length).toBeGreaterThanOrEqual(1);
    expect((failed[0].payload as any).cooldownMs).toBeGreaterThanOrEqual(60_000);
    // 确定性兜底生效：消息被骨架摘要压缩（保转录）
    expect(events.some(e => e.type === 'loop.compact_deterministic')).toBe(true);
    const finalCall = llm.calls.at(-1)!;
    expect(finalCall.messages.some(m => m.content.includes('deterministic fallback compression'))).toBe(true);
  });
});

describe('AgentLoop × 空回答守卫 — 假终答绝不静默交付', () => {
  const echoStub = (): Tool => ({
    name: 'echo', description: '', inputSchema: { type: 'object' }, source: 'builtin', permission: 'auto',
    invoke: async (input: any) => ({ ok: true, data: { got: input } }),
  });

  it('模型回空 content → 重询一次后给出真答案；事件留痕', async () => {
    const llm = new ScriptedLLM([
      { stopReason: 'tool_use', toolCalls: [toolCall('c1', 'echo')], content: '' },
      { stopReason: 'end', content: '' },            // 假终答（用户实测的 bug）
      { stopReason: 'end', content: '这是真正的最终回答' },
    ]);
    const { loop, events } = harness({ llm, tools: [echoStub()] });
    const r = await loop.run();
    expect(r.status).toBe('completed');
    expect(r.finalContent).toBe('这是真正的最终回答');
    expect(events.some(e => e.type === 'loop.empty_answer_rejected')).toBe(true);
    // 重询指令进入了下一轮上下文
    expect(llm.calls[2].messages.some(m => m.content?.includes('EMPTY'))).toBe(true);
  });

  it('连续空回答 → 强制无工具收尾；仍空则回退最近非空 assistant 内容', async () => {
    const llm = new ScriptedLLM([
      { stopReason: 'tool_use', toolCalls: [toolCall('c1', 'echo')], content: '中间我写过一段有内容的说明' },
      { stopReason: 'end', content: '' },
      { stopReason: 'end', content: '' },
      { stopReason: 'end', content: '' },            // 两次重询仍空
      { stopReason: 'end', content: '' },            // 强制收尾调用也回空 → 历史回退
    ]);
    const { loop, events } = harness({ llm, tools: [echoStub()] });
    const r = await loop.run();
    expect(r.status).toBe('completed');
    // 空回答守卫重询 2 次后走强制收尾；收尾也空 → 回退历史非空内容
    expect(r.finalContent.length).toBeGreaterThan(0);
    expect(events.some(e => e.type === 'loop.empty_answer_rejected')).toBe(true);
  });
});

describe('AgentLoop × 未竟任务守卫 — 承诺式假终答（用户实测 bug）', () => {
  const todoTool = (): Tool => ({
    name: 'todo_write', description: '', inputSchema: { type: 'object' }, source: 'builtin', permission: 'auto',
    invoke: async (input: any, ctx: any) => {
      ctx?.emit({ type: 'todo.updated', payload: { todos: input.todos ?? [] } });
      return { ok: true, data: { todos: input.todos ?? [] } };
    },
  });
  const writeStub = (): Tool => ({
    name: 'fs_write', description: '', inputSchema: { type: 'object' }, source: 'builtin', permission: 'auto',
    effects: { writesFilesystem: true },
    invoke: async (input: any) => ({ ok: true, data: { path: input.path } }),
  });

  it('清单有未完成项 + 回答以"现在我会撰写最终报告"收尾 → 打回，模型补完交付', async () => {
    const todos = [
      { content: '多源检索', status: 'completed' },
      { content: '撰写带引用的调研报告并落盘 research/', status: 'pending' },
      { content: '交付前自检', status: 'pending' },
    ];
    const llm = new ScriptedLLM([
      { stopReason: 'tool_use', toolCalls: [toolCall('t', 'todo_write', { todos })], content: '' },
      // 用户实测的假终答：先陈述核验结果、再承诺写报告，不带工具调用
      { stopReason: 'end', content: 'Logseq 最新正式版为 2.0.2，已核实。关键事实核验完毕，现在我会撰写最终报告。' },
      { stopReason: 'tool_use', toolCalls: [toolCall('w', 'fs_write', { path: 'research/report.md', content: '# 报告' })], content: '' },
      { stopReason: 'tool_use', toolCalls: [toolCall('t2', 'todo_write', { todos: todos.map(t => ({ ...t, status: 'completed' })) })], content: '' },
      { stopReason: 'end', content: '## 调研完成\n报告已落盘 research/report.md，附引用清单与置信度标注。' },
    ]);
    const { loop, events } = harness({ llm, tools: [todoTool(), writeStub()], workspaceDir: tmpDir });
    const r = await loop.run();

    expect(r.status).toBe('completed');
    expect(r.finalContent).toContain('报告已落盘');
    expect(events.some(e => e.type === 'loop.todo_gate_rejected')).toBe(true);
    // 打回指令带上了欠账清单
    const pushback = llm.calls[2].messages.find(m => m.content?.includes('PREMATURE FINAL ANSWER REJECTED'));
    expect(pushback?.content).toContain('撰写带引用的调研报告并落盘');
  });

  it('清单未完成但回答是正常交付（无未来承诺收尾）→ 不打回（保护收口语义）', async () => {
    const llm = new ScriptedLLM([
      { stopReason: 'tool_use', toolCalls: [toolCall('t', 'todo_write', { todos: [
        { content: 'a', status: 'completed' }, { content: 'b', status: 'in_progress' },
      ] })], content: '' },
      { stopReason: 'end', content: 'SUMMARY' },
    ]);
    const { loop, events } = harness({ llm, tools: [todoTool(), writeStub()], workspaceDir: tmpDir });
    const r = await loop.run();
    expect(r.status).toBe('completed');
    expect(r.finalContent).toBe('SUMMARY');
    expect(events.some(e => e.type === 'loop.todo_gate_rejected')).toBe(false);
  });
});

describe('承诺检测 — PawBench 实测补充（"Let me write it" 曾漏网）', () => {
  it('中段叙述 + "Let me write it." 收尾 → 命中未来承诺', async () => {
    const { endsWithFutureWorkPromise } = await import('../quality-gate.js');
    expect(endsWithFutureWorkPromise('Since I cannot see the data, the script must be data-driven: discover issues at runtime, fix them, and log every fix. Let me write it.')).toBe(true);
    expect(endsWithFutureWorkPromise('好的，让我现在写迁移脚本。')).toBe(true);
    // 正常结论不含承诺
    expect(endsWithFutureWorkPromise('## 结论\n已生成 output/triage.json，共分类 8 封邮件。')).toBe(false);
  });
});
