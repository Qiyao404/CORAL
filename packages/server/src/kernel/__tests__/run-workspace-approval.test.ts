import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const tmp = mkdtempSync(join(tmpdir(), 'coral-approval-'));
// 验证工程关闭（脚本化桩对额外 LLM 调用敏感 — 预热/验证门会打乱调用序列）
writeFileSync(join(tmp, 'run-budget.json'), JSON.stringify({ verificationEnabled: false }), 'utf-8');
process.env.DATABASE_PATH = join(tmp, 'runs.db');
process.env.RUN_MAX_STEPS = '10';

const wsDir = join(tmp, 'project');

const { RunEngine } = await import('../../kernel/run-engine.js');
const { RunStore } = await import('../../store/run-store.js');
const { RunEventStore } = await import('../../store/run-event-store.js');
const { CheckpointStore } = await import('../../store/checkpoint-store.js');
const { WorkspaceService } = await import('../../services/workspace-service.js');
const { FilesystemSkillRegistry } = await import('../../skill-runtime/filesystem-registry.js');
const { SkillExecutor } = await import('../../skill-runtime/skill-executor.js');
const { closeDb } = await import('../../store/index.js');

let engine: RunEngine;
let runStore: RunStore;
let eventStore: RunEventStore;
let wsAsk: string;
let wsReadonly: string;
let wsAuto: string;
let workspaceSvc: import('../../services/workspace-service.js').WorkspaceService;

// 三个权限档各用独立目录（服务禁止同目录重复绑定）
const askDir = join(wsDir, 'ask');
const roDir = join(wsDir, 'readonly');
const autoDir = join(wsDir, 'auto');

beforeAll(async () => {
  for (const d of [wsDir, askDir, roDir, autoDir]) {
    mkdirSync(d, { recursive: true });
  }
  writeFileSync(join(askDir, 'existing.md'), '# 旧标题\n\n旧内容。\n', 'utf-8');

  const skillsDir = join(tmp, 'skills');
  mkdirSync(skillsDir, { recursive: true });
  const skillRegistry = new FilesystemSkillRegistry(skillsDir);
  await skillRegistry.reloadAll();

  runStore = new RunStore();
  eventStore = new RunEventStore();
  workspaceSvc = new WorkspaceService();
  // 幂等创建（按名查，同目录禁止重复绑定是服务的不变量 — 各档独立目录）
  const ensure = (name: string, dir: string, permission: string) => {
    const byName = workspaceSvc.list().items.find(w => w.name === name);
    if (byName) return byName.id;
    return workspaceSvc.create({ name, dir, permission: permission as any }).id;
  };
  wsAsk = ensure('ask 区', askDir, 'ask');
  wsReadonly = ensure('只读区', roDir, 'readonly');
  wsAuto = ensure('auto 区', autoDir, 'auto');

  engine = new RunEngine({
    llm: makeLLMFactory(),
    skillRegistry,
    skillExecutor: new SkillExecutor(skillRegistry),
    runStore,
    eventStore,
    checkpointStore: new CheckpointStore(),
  });
});
afterAll(() => {
  closeDb();
  rmSync(tmp, { recursive: true, force: true });
});

/** 脚本工厂：每次 newEngine 都拿全新脚本；reqs 记下每一次模型调用收到的消息（看模型到底看到了什么） */
let script: Array<Partial<import('../../providers/types.js').ChatResponse>> = [];
function makeLLMFactory() {
  return {
    calls: 0,
    reqs: [] as Array<{ messages: Array<{ role: string; content: unknown }> }>,
    async chat(req: { messages: Array<{ role: string; content: unknown }> }): Promise<import('../../providers/types.js').ChatResponse> {
      this.calls++;
      this.reqs.push({ messages: req.messages.map(m => ({ ...m })) });
      const item = script[this.calls - 1] ?? { content: '默认', stopReason: 'end' };
      return {
        content: item.content ?? '',
        toolCalls: item.toolCalls ?? [],
        usage: item.usage ?? { inputTokens: 10, outputTokens: 5 },
        stopReason: item.stopReason ?? 'end',
      };
    },
    async complete(): Promise<{ content: string }> {
      return { content: '（测试摘要）' };
    },
  } as any;
}

const wait = (ms: number) => new Promise(r => setTimeout(r, ms));
async function waitTerminal(runId: string, timeoutMs = 5000): Promise<void> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const run = runStore.get(runId);
    if (run && ['completed', 'failed', 'cancelled'].includes(run.status)) return;
    await wait(30);
  }
}
async function waitStatus(runId: string, status: string, timeoutMs = 5000): Promise<void> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (runStore.get(runId)?.status === status) return;
    await wait(30);
  }
}

const fsWriteRound = (path: string, content: string) => ({
  stopReason: 'tool_use' as const,
  toolCalls: [{ id: 'c1', name: 'fs_write', input: { path, content } }],
  content: '',
});

describe('M1-10：工作区 + 审批流（run-engine）', () => {
  it('ask 档：fs_write 触发 waiting_human + diff 预览事件 → 批准 → 文件落盘', async () => {
    const ws = workspaceSvc.get(wsAsk)!;
    script = [fsWriteRound('new-report.md', '# 报告\n\n内容'), { stopReason: 'end', content: '已写入报告' }];
    (engine.deps.llm as any).calls = 0;

    const { runId } = engine.startRun({ goal: '写个报告', workspaceId: ws.id });
    await waitStatus(runId, 'waiting_human');

    // 审批事件带 diff
    const reqEvent = eventStore.listByRun(runId).find(e => e.type === 'tool.approval_required');
    expect(reqEvent).toBeTruthy();
    expect(reqEvent!.payload.diff).toContain('+内容');
    expect(reqEvent!.payload.tool).toBe('fs_write');
    expect(runStore.get(runId)!.status).toBe('waiting_human');
    const pending = engine.listPendingApprovals(runId);
    expect(pending).toHaveLength(1);
    expect(pending[0]).not.toHaveProperty('input');
    expect(pending[0]).not.toHaveProperty('diff');
    expect(pending[0]).toMatchObject({ file: 'new-report.md' });
    expect(engine.listPendingApprovals(runId, true)[0]).toMatchObject({
      approvalId: reqEvent!.payload.approvalId, input: reqEvent!.payload.input, diff: reqEvent!.payload.diff,
    });

    // 批准
    expect(engine.resolveApproval(runId, reqEvent!.payload.approvalId, true)).toBe(true);
    await waitTerminal(runId);

    expect(readFileSync(join(askDir, 'new-report.md'), 'utf-8')).toContain('# 报告');
    const run = runStore.get(runId)!;
    expect(run.status).toBe('completed');
    const types = eventStore.listByRun(runId).map(e => e.type);
    expect(types).toContain('tool.approval_resolved');
    expect(types.filter(t => t === 'tool.approval_resolved')).toHaveLength(1);
  });

  it('ask 档：拒绝 → APPROVAL_DENIED 工具结果（模型可见），文件不落盘', async () => {
    script = [fsWriteRound('rejected.md', '不该写入'), { stopReason: 'end', content: '被拒，改用别的方式' }];
    (engine.deps.llm as any).calls = 0;
    const { runId } = engine.startRun({ goal: '写文件', workspaceId: wsAsk });
    await waitStatus(runId, 'waiting_human');
    const [req] = eventStore.listByRun(runId).filter(e => e.type === 'tool.approval_required').slice(-1);
    engine.resolveApproval(runId, req.payload.approvalId, false);
    await waitTerminal(runId);

    expect(existsSync(join(askDir, 'rejected.md'))).toBe(false);
    const run = runStore.get(runId)!;
    expect(run.status).toBe('completed'); // 模型收到拒绝后自行收尾
  });

  it('readonly 档：fs_write 不在工具集 → TOOL_NOT_FOUND', async () => {
    script = [{
      stopReason: 'tool_use',
      toolCalls: [{ id: 'c', name: 'fs_write', input: { path: 'x.md', content: 'x' } }],
      content: '',
    }, { stopReason: 'end', content: '只读区写不了' }];
    (engine.deps.llm as any).calls = 0;
    const { runId } = engine.startRun({ goal: '尝试写入', workspaceId: wsReadonly });
    await waitTerminal(runId);

    const types = eventStore.listByRun(runId).map(e => e.type);
    expect(types).not.toContain('tool.approval_required'); // 没进审批流
    const run = runStore.get(runId)!;
    expect(run.status).toBe('completed');
  });

  it('auto 档：fs_write 直接执行（无审批事件），文件落盘', async () => {
    script = [fsWriteRound('auto.md', '直接写入'), { stopReason: 'end', content: '完成' }];
    (engine.deps.llm as any).calls = 0;
    const { runId } = engine.startRun({ goal: '快速写入', workspaceId: wsAuto });
    await waitTerminal(runId);

    expect(readFileSync(join(autoDir, 'auto.md'), 'utf-8')).toContain('直接写入');
    expect(eventStore.listByRun(runId).map(e => e.type)).not.toContain('tool.approval_required');
  });

  it('auto 档：docx_write 也直接执行（无审批事件）', async () => {
    script = [{
      stopReason: 'tool_use',
      toolCalls: [{ id: 'dw', name: 'docx_write', input: { path: 'auto-纪要.docx', content: '# 浓缩版\n自动档直写内容' } }],
      content: '',
    }, { stopReason: 'end', content: '完成' }];
    (engine.deps.llm as any).calls = 0;
    const r2 = engine.startRun({ goal: 'auto 生成 word', workspaceId: wsAuto });
    await waitTerminal(r2.runId);

    expect(eventStore.listByRun(r2.runId).map(e => e.type)).not.toContain('tool.approval_required');
    expect(existsSync(join(autoDir, 'auto-纪要.docx'))).toBe(true);
  });

  it('无工作区：fs 工具不在工具集；不存在的 workspaceId 报错', async () => {
    script = [{ stopReason: 'end', content: '无工作区也能干活' }];
    (engine.deps.llm as any).calls = 0;
    const { runId } = engine.startRun({ goal: '纯聊天' });
    await waitTerminal(runId);
    expect(runStore.get(runId)!.status).toBe('completed');

    expect(() => engine.startRun({ goal: 'g', workspaceId: 'ws_ghost' })).toThrow(/不存在/);
  });

  it('取消时挂起的审批被拒绝（loop 不悬挂）', async () => {
    script = [fsWriteRound('never.md', 'x'), { stopReason: 'end', content: 'x' }];
    (engine.deps.llm as any).calls = 0;
    const { runId } = engine.startRun({ goal: '写一半取消', workspaceId: wsAsk });
    await waitStatus(runId, 'waiting_human');
    engine.cancelRun(runId);
    await waitTerminal(runId);
    expect(runStore.get(runId)!.status).toBe('cancelled');
    expect(existsSync(join(askDir, 'never.md'))).toBe(false);
  });
});

describe('ESTOP 急停哨兵 + 审批选择记忆（E5/E6）', () => {
  it('ESTOP 拉闸 → startRun 拒绝；解除 → 恢复', async () => {
    const { engageEstop, releaseEstop } = await import('../../services/estop.js');
    engageEstop('测试拉闸');
    try {
      expect(() => engine.startRun({ goal: 'g' })).toThrow(/ESTOP/);
      expect(() => engine.startRun({ goal: 'g' })).toThrow(/测试拉闸/);
    } finally {
      releaseEstop();
    }
    // 解除后正常起跑
    script = [{ stopReason: 'end', content: 'ok' }];
    (engine.deps.llm as any).calls = 0;
    const { runId } = engine.startRun({ goal: '解除后正常' });
    await waitTerminal(runId);
    expect(runStore.get(runId)!.status).toBe('completed');
  });

  it('审批选择记忆：scope=session 后，同工作区同工具后续自动放行（tool.approval_auto）', async () => {
    engine.clearSessionApprovalRules();
    // 第一次：正常走人工审批，批的时候带 scope=session
    script = [fsWriteRound('memo-1.md', '第一次写入'), { stopReason: 'end', content: 'done' }];
    (engine.deps.llm as any).calls = 0;
    const first = engine.startRun({ goal: '写入备忘', workspaceId: wsAsk });
    await waitStatus(first.runId, 'waiting_human');
    const [req1] = eventStore.listByRun(first.runId).filter(e => e.type === 'tool.approval_required').slice(-1);
    expect(engine.resolveApproval(first.runId, req1.payload.approvalId, true, 'session')).toBe(true);
    await waitTerminal(first.runId);
    expect(readFileSync(join(askDir, 'memo-1.md'), 'utf-8')).toContain('第一次写入');

    // 第二次：同工具同工作区 → 不再进人工（approval_auto 事件）
    script = [fsWriteRound('memo-2.md', '第二次写入'), { stopReason: 'end', content: 'done' }];
    (engine.deps.llm as any).calls = 0;
    const second = engine.startRun({ goal: '再写一条', workspaceId: wsAsk });
    await waitTerminal(second.runId);
    const types = eventStore.listByRun(second.runId).map(e => e.type);
    expect(types).not.toContain('tool.approval_required');
    expect(types).toContain('tool.approval_auto');
    expect(readFileSync(join(askDir, 'memo-2.md'), 'utf-8')).toContain('第二次写入');

    // 反悔通道：清空记忆后恢复人工
    expect(engine.clearSessionApprovalRules()).toBe(1);
    script = [fsWriteRound('memo-3.md', '第三次写入'), { stopReason: 'end', content: 'done' }];
    (engine.deps.llm as any).calls = 0;
    const third = engine.startRun({ goal: '第三条', workspaceId: wsAsk });
    await waitStatus(third.runId, 'waiting_human');
    const [req3] = eventStore.listByRun(third.runId).filter(e => e.type === 'tool.approval_required').slice(-1);
    engine.resolveApproval(third.runId, req3.payload.approvalId, false);
    await waitTerminal(third.runId);
    expect(existsSync(join(askDir, 'memo-3.md'))).toBe(false);
  });

  it('斜杠命令：/cmd 在 startRun 内展开（事件带 expandedFrom）', async () => {
    const { seedSlashCommands } = await import('../../services/slash-commands.js');
    const dataDir = (await import('path')).dirname(process.env.DATABASE_PATH as string);
    seedSlashCommands(dataDir);
    script = [{ stopReason: 'end', content: 'ok' }];
    (engine.deps.llm as any).calls = 0;
    const { runId } = engine.startRun({ goal: '/research 智能体安全' });
    await waitTerminal(runId);
    const created = eventStore.listByRun(runId).find(e => e.type === 'run.created')!;
    expect(created.payload.expandedFrom).toContain('research');
    expect(created.payload.goal).toContain('智能体安全');
    expect(String(created.payload.goal).startsWith('/research')).toBe(false);
  });
});

describe('审批"拒绝并说明"：拒绝时留的话，模型要看得见', () => {
  /** 模型在各步收到的工具结果文字 */
  const toolResultTexts = () =>
    ((engine.deps.llm as any).reqs as Array<{ messages: Array<{ role: string; content: unknown }> }>)
      .flatMap(r => r.messages.filter(m => m.role === 'tool').map(m => (typeof m.content === 'string' ? m.content : JSON.stringify(m.content))));
  const resetScript = (rounds: Array<Partial<import('../../providers/types.js').ChatResponse>>) => {
    script = rounds;
    (engine.deps.llm as any).calls = 0;
    (engine.deps.llm as any).reqs = [];
  };
  const OLD_TEXT = '工具 fs_write 需要人工审批，当前未获批准';

  it('带说明拒绝 → 模型在下一步的工具结果里看到这句说明；审批事件记下原因；文件不落盘', async () => {
    resetScript([fsWriteRound('with-reason.md', '不该写入'), { stopReason: 'end', content: '好的，换个文件名再写' }]);
    const { runId } = engine.startRun({ goal: '写文件', workspaceId: wsAsk });
    await waitStatus(runId, 'waiting_human');
    const [req] = eventStore.listByRun(runId).filter(e => e.type === 'tool.approval_required').slice(-1);
    expect(engine.resolveApproval(runId, req.payload.approvalId, false, 'once', '换个文件名，别新建这个')).toBe(true);
    await waitTerminal(runId);

    const texts = toolResultTexts();
    expect(texts).toHaveLength(1); // 前提：模型确实收到了这次工具调用的结果
    expect(texts[0]).toContain('APPROVAL_DENIED');
    expect(texts[0]).toContain('用户拒绝了这次调用');
    expect(texts[0]).toContain('换个文件名，别新建这个');
    const resolved = eventStore.listByRun(runId).find(e => e.type === 'tool.approval_resolved')!;
    expect(resolved.payload.approved).toBe(false);
    expect(resolved.payload.reason).toBe('换个文件名，别新建这个');
    expect(existsSync(join(askDir, 'with-reason.md'))).toBe(false);
    expect(runStore.get(runId)!.status).toBe('completed');
  });

  it('不带说明拒绝 → 回给模型的文案与原来逐字相同；事件里不带原因（回归）', async () => {
    resetScript([fsWriteRound('no-reason.md', '不该写入'), { stopReason: 'end', content: '知道了' }]);
    const { runId } = engine.startRun({ goal: '写文件', workspaceId: wsAsk });
    await waitStatus(runId, 'waiting_human');
    const [req] = eventStore.listByRun(runId).filter(e => e.type === 'tool.approval_required').slice(-1);
    engine.resolveApproval(runId, req.payload.approvalId, false);
    await waitTerminal(runId);

    const texts = toolResultTexts();
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain(OLD_TEXT);
    expect(texts[0]).not.toContain('用户拒绝');
    const resolved = eventStore.listByRun(runId).find(e => e.type === 'tool.approval_resolved')!;
    expect(resolved.payload).not.toHaveProperty('reason');
  });

  it('无人值守：审批不等人，文案照旧、不带说明', async () => {
    resetScript([fsWriteRound('unattended.md', '不该写入'), { stopReason: 'end', content: '知道了' }]);
    const { runId } = engine.startRun({ goal: '写文件', workspaceId: wsAsk, unattended: true });
    await waitTerminal(runId);
    expect(runStore.get(runId)!.status).toBe('completed');
    const texts = toolResultTexts();
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain(OLD_TEXT);
    expect(texts[0]).not.toContain('用户拒绝');
    expect(existsSync(join(askDir, 'unattended.md'))).toBe(false);
  });
});
