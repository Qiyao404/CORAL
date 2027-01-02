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
  it('工具已经提供给模型后切为只读，原自动档也不能再写入', async () => {
    const file = 'downgrade.md';
    const llm = engine.deps.llm as any;
    const original = llm.chat;
    let offered = false;
    llm.chat = async (req: any) => {
      if (!llm.calls) {
        offered = req.tools.some((t: any) => t.name === 'fs_write');
        workspaceSvc.update(wsAuto, { permission: 'readonly' });
      }
      return original.call(llm, req);
    };
    script = [fsWriteRound(file, '旧权限不应生效'), { stopReason: 'end', content: '操作结束' }];
    llm.calls = 0;
    try {
      const { runId } = engine.startRun({ goal: '保存新内容', workspaceId: wsAuto });
      await waitTerminal(runId);
      const events = eventStore.listByRun(runId);
      expect(offered).toBe(true);
      expect(events.some(e => e.type === 'tool.call_started' && e.toolName === 'fs_write')).toBe(true);
      expect(workspaceSvc.get(wsAuto)?.permission).toBe('readonly');
      expect(existsSync(join(autoDir, file))).toBe(false);
      expect(events.find(e => e.type === 'tool.call_failed')?.payload.error.code).toBe('APPROVAL_DENIED');
      expect(engine.listPendingApprovals(runId)).toEqual([]);
    } finally {
      llm.chat = original;
      workspaceSvc.update(wsAuto, { permission: 'auto' });
    }
  });

  it('快速模式下即使指定了可写工作区也引导给出附件，不提示写入磁盘', async () => {
    const html = '<html><body>答复</body></html>';
    script = [{ stopReason: 'end', content: html }];
    (engine.deps.llm as any).calls = 0;
    const { runId } = engine.startRun({ goal: '生成答复.html', workspaceId: wsAuto, answerMode: 'quick' });
    await waitTerminal(runId);
    const events = eventStore.listByRun(runId);
    expect(events.find(e => e.type === 'run.created')?.payload.answerMode).toBe('quick');
    expect(runStore.get(runId)?.final_content).toBe(html);
    expect(events.find(e => e.type === 'run.started')?.payload.fileHint).toContain('作为附件');
    expect(eventStore.listArtifacts(runId).map(e => e.payload.action)).toEqual(['download']);
    expect(existsSync(join(autoDir, '答复.html'))).toBe(false);
  });

  it('索要 HTML 时其他格式的工作底稿不代表交付，完整网页可以作为附件下载', async () => {
    for (const attach of [false, true]) {
      const note = attach ? 'reference.md' : 'reference.txt';
      const html = '<html><body>邀请函</body></html>';
      script = [fsWriteRound(note, '素材'), { stopReason: 'end', content: attach ? html : '已经生成了。' }];
      (engine.deps.llm as any).calls = 0;
      const { runId } = engine.startRun({ goal: '请生成邀请函.html', workspaceId: wsAuto });
      await waitTerminal(runId);
      const files = eventStore.listArtifacts(runId).map(e => e.payload);
      expect(files[0].rel).toBe(note);
      const started = eventStore.listByRun(runId).find(e => e.type === 'run.started')!.payload;
      expect(started.requestedFile).toBe('邀请函.html');
      expect(started.fileHint).toContain(started.requestedFile);
      expect(readFileSync(join(autoDir, note), 'utf8')).toBe('素材');
      const run = runStore.get(runId)!;
      expect(run.end_reason).toBe(attach ? 'final_answer' : 'delivery_missing');
      expect(files.length).toBe(attach ? 2 : 1);
      if (attach) {
        expect(files[1]).toMatchObject({ action: 'download', name: '邀请函.html' });
        expect(run.final_content!.slice(files[1].start, files[1].end)).toBe(html);
      }
    }
  });

  it('写入被拦且模型仍声称已保存时标为交付未完成，同目标读后补写成功才解除', async () => {
    const file = 'blocked.md';
    writeFileSync(join(autoDir, file), '原文');
    const run = async (recover: boolean) => {
      script = [fsWriteRound(file, '盲写'), fsWriteRound(recover ? 'extra.txt' : 'other.txt', '另一个目标')];
      if (recover) script.push({ stopReason: 'tool_use', toolCalls: [{ id: 'read', name: 'fs_read', input: { path: file } }] }, fsWriteRound(file, '修正版'));
      script.push({ stopReason: 'end', content: '均已保存' });
      (engine.deps.llm as any).calls = 0;
      const { runId } = engine.startRun({ goal: '处理会议记录', workspaceId: wsAuto });
      await waitTerminal(runId);
      const events = eventStore.listByRun(runId);
      expect(events.find(e => e.type === 'tool.call_failed')?.payload.error.code).toBe('FACTS_REQUIRED');
      expect(events.some(e => e.type === 'artifact' && e.payload.rel !== file)).toBe(true);
      const row = runStore.get(runId)!;
      expect(row.final_content).toBe('均已保存');
      expect(events.find(e => e.type === 'run.completed')?.payload.endReason).toBe(row.end_reason);
      return row.end_reason;
    };
    expect(await run(false)).toBe('delivery_missing');
    expect(readFileSync(join(autoDir, file), 'utf8')).toBe('原文');
    expect(await run(true)).toBe('final_answer');
    expect(readFileSync(join(autoDir, file), 'utf8')).toBe('修正版');
  });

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
    expect(reqEvent!.payload.fileAction).toBe('create');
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

  it('同版本多处修改只审一份差异，等待中原文变化则旧同意失效且不记授权', async () => {
    const path = 'draft.txt';
    const file = join(askDir, path);
    const before = '第一段\n中间\n最后一段';
    writeFileSync(file, before);
    const start = async () => {
      script = [
        { stopReason: 'tool_use', toolCalls: [{ id: 'read', name: 'fs_read', input: { path } }] },
        { stopReason: 'tool_use', toolCalls: [{ id: 'edit', name: 'fs_edit', input: {
          path, old_text: '第一段', new_text: '一', additional_edits: [{ old_text: '最后一段', new_text: '末$&' }],
        } }] }, { stopReason: 'end', content: '本轮结束' },
      ];
      (engine.deps.llm as any).calls = 0;
      const { runId } = engine.startRun({ goal: '修订两处', workspaceId: wsAsk });
      await waitStatus(runId, 'waiting_human');
      const pending = engine.listPendingApprovals(runId, true);
      expect(pending).toHaveLength(1);
      expect(pending[0].tool).toBe('fs_edit');
      expect(eventStore.listByRun(runId).find(e => e.type === 'tool.approval_required')?.payload.fileAction).toBe('modify');
      return { runId, ...pending[0] };
    };
    const stale = await start();
    writeFileSync(file, before + '\n他人批注');
    expect(engine.resolveApproval(stale.runId, stale.approvalId, true, 'session')).toBe('stale');
    await waitTerminal(stale.runId);
    expect(readFileSync(file, 'utf8')).toBe(before + '\n他人批注');
    expect(eventStore.listByRun(stale.runId).find(e => e.type === 'tool.approval_resolved')?.payload.approved).toBe(false);
    const rejected = await start();
    expect(rejected.diff).toContain('+末$&');
    expect(engine.resolveApproval(rejected.runId, rejected.approvalId, false)).toBe(true);
    await waitTerminal(rejected.runId);
    expect(readFileSync(file, 'utf8')).toBe(before + '\n他人批注');
    const approved = await start();
    expect(approved.diff).toContain('+一');
    expect(approved.diff).toContain('+末$&');
    expect(engine.resolveApproval(approved.runId, approved.approvalId, true)).toBe(true);
    await waitTerminal(approved.runId);
    expect(readFileSync(file, 'utf8')).toBe('一\n中间\n末$&\n他人批注');
    expect(eventStore.listArtifacts(approved.runId)).toHaveLength(1);
  });

  it('全局自动写入可跨任务生效，拒绝只读区，关闭后下一次写入必须确认', async () => {
    const file = 'global.html';
    const run = (ws: string, name = file) => {
      script = [fsWriteRound(name, '初版'), { stopReason: 'end', content: '已结束' }];
      (engine.deps.llm as any).calls = 0;
      return engine.startRun({ goal: '导出页面', workspaceId: ws }).runId;
    };
    expect(workspaceSvc.get(wsAsk)?.permission).toBe('ask');
    workspaceSvc.setAutoApproveFiles(true);
    try {
      expect(new WorkspaceService().autoApproveFiles()).toBe(true);
      const first = run(wsAsk);
      await waitTerminal(first);
      expect(eventStore.listByRun(first).find(e => e.type === 'tool.approval_auto')?.payload)
        .toMatchObject({ tool: 'fs_write', rule: 'global_files' });
      expect(readFileSync(join(askDir, file), 'utf8')).toBe('初版');
      script = [
        { stopReason: 'tool_use', toolCalls: [{ id: 'r', name: 'fs_read', input: { path: file } }] },
        { stopReason: 'tool_use', toolCalls: [{ id: 'm', name: 'fs_edit', input: { path: file, old_text: '初版', new_text: '改版' } }] },
        { stopReason: 'end', content: '修改已保存' },
      ];
      (engine.deps.llm as any).calls = 0;
      const edit = engine.startRun({ goal: '修改页面', workspaceId: wsAsk }).runId;
      await waitTerminal(edit);
      expect(eventStore.listByRun(edit).find(e => e.type === 'tool.approval_auto')?.payload.tool).toBe('fs_edit');
      expect(readFileSync(join(askDir, file), 'utf8')).toBe('改版');
      const blocked = run(wsReadonly);
      await waitTerminal(blocked);
      expect(eventStore.listByRun(blocked).some(e => e.type === 'tool.call_failed' && e.toolName === 'fs_write')).toBe(true);
      expect(existsSync(join(roDir, file))).toBe(false);
    } finally {
      workspaceSvc.setAutoApproveFiles(false);
    }
    const last = run(wsAsk, 'after-global.html');
    await waitStatus(last, 'waiting_human');
    const [req] = engine.listPendingApprovals(last);
    expect(req.tool).toBe('fs_write');
    expect(engine.resolveApproval(last, req.approvalId, false)).toBe(true);
    await waitTerminal(last);
    expect(existsSync(join(askDir, 'after-global.html'))).toBe(false);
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
    expect(run.end_reason).toBe('write_declined'); // 不需要再催用户批准同一次写入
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

  const xlsxRound = (path: string) => ({
    stopReason: 'tool_use' as const,
    toolCalls: [{ id: 'xw', name: 'xlsx_write', input: { path, content: '| 门店 | 营收 |\n|---|---|\n| 城东店 | 128.5 |' } }],
    content: '',
  });

  it('xlsx_write 按档位走：ask 档审批卡上预览的是将写入的表格；auto 档直接执行、文件落盘', async () => {
    script = [xlsxRound('ask-table.xlsx'), { stopReason: 'end', content: '已生成' }];
    (engine.deps.llm as any).calls = 0;
    const ask = engine.startRun({ goal: '生成 excel', workspaceId: wsAsk });
    await waitStatus(ask.runId, 'waiting_human');
    const reqEvent = eventStore.listByRun(ask.runId).find(e => e.type === 'tool.approval_required');
    expect(reqEvent).toBeTruthy();
    expect(reqEvent!.payload.tool).toBe('xlsx_write');
    expect(reqEvent!.payload.diff).toContain('| 城东店 | 128.5 |'); // 二进制文件没有旧文本可比，预览给将写入的正文
    expect(existsSync(join(askDir, 'ask-table.xlsx'))).toBe(false); // 前提：批准前没落盘
    expect(engine.resolveApproval(ask.runId, reqEvent!.payload.approvalId, true)).toBe(true);
    await waitTerminal(ask.runId);
    expect(existsSync(join(askDir, 'ask-table.xlsx'))).toBe(true);

    script = [xlsxRound('auto-table.xlsx'), { stopReason: 'end', content: '完成' }];
    (engine.deps.llm as any).calls = 0;
    const auto = engine.startRun({ goal: 'auto 生成 excel', workspaceId: wsAuto });
    await waitTerminal(auto.runId);
    expect(eventStore.listByRun(auto.runId).map(e => e.type)).not.toContain('tool.approval_required');
    expect(existsSync(join(autoDir, 'auto-table.xlsx'))).toBe(true);
  });

  it('csv_write 也按档位走：readonly 档不在工具集；auto 档直接执行，写出的文件带 BOM', async () => {
    const csvRound = (path: string) => ({
      stopReason: 'tool_use' as const,
      toolCalls: [{ id: 'cw', name: 'csv_write', input: { path, content: '| 名称 |\n|---|\n| 甲 |' } }],
      content: '',
    });
    script = [csvRound('ro.csv'), { stopReason: 'end', content: '只读区写不了' }];
    (engine.deps.llm as any).calls = 0;
    const ro = engine.startRun({ goal: '只读区生成 csv', workspaceId: wsReadonly });
    await waitTerminal(ro.runId);
    expect(existsSync(join(roDir, 'ro.csv'))).toBe(false);
    // 文件不存在还分不出"工具不在集里"和"卡在审批上"——看工具结果和事件
    expect(eventStore.listByRun(ro.runId).map(e => e.type)).not.toContain('tool.approval_required');
    const roToolMsg = (engine.deps.llm as any).reqs.at(-1).messages.find((m: any) => m.role === 'tool');
    expect(JSON.stringify(roToolMsg?.content)).toContain('TOOL_NOT_FOUND');

    script = [csvRound('auto.csv'), { stopReason: 'end', content: '完成' }];
    (engine.deps.llm as any).calls = 0;
    const auto = engine.startRun({ goal: 'auto 生成 csv', workspaceId: wsAuto });
    await waitTerminal(auto.runId);
    expect([...readFileSync(join(autoDir, 'auto.csv')).subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
  });

  it('pptx_write / pdf_write 也按档位走：readonly 档不在工具集；auto 档直接执行、文件落盘', async () => {
    const deckRound = (path: string) => ({
      stopReason: 'tool_use' as const,
      toolCalls: [{ id: 'pw', name: 'pptx_write', input: { path, content: '# 甲\n\n## 一\n\n- 要点' } }],
      content: '',
    });
    script = [deckRound('ro.pptx'), { stopReason: 'end', content: '只读区写不了' }];
    (engine.deps.llm as any).calls = 0;
    const ro = engine.startRun({ goal: '只读区生成 ppt', workspaceId: wsReadonly });
    await waitTerminal(ro.runId);
    expect(existsSync(join(roDir, 'ro.pptx'))).toBe(false);
    expect(eventStore.listByRun(ro.runId).map(e => e.type)).not.toContain('tool.approval_required');
    const roToolMsg = (engine.deps.llm as any).reqs.at(-1).messages.find((m: any) => m.role === 'tool');
    expect(JSON.stringify(roToolMsg?.content)).toContain('TOOL_NOT_FOUND');

    script = [deckRound('auto.pptx'), { stopReason: 'end', content: '完成' }];
    (engine.deps.llm as any).calls = 0;
    const auto = engine.startRun({ goal: 'auto 生成 ppt', workspaceId: wsAuto });
    await waitTerminal(auto.runId);
    expect(existsSync(join(autoDir, 'auto.pptx'))).toBe(true);
    expect(readFileSync(join(autoDir, 'auto.pptx')).subarray(0, 2).toString('latin1')).toBe('PK');

    const pdfRound = (path: string) => ({
      stopReason: 'tool_use' as const,
      toolCalls: [{ id: 'pd', name: 'pdf_write', input: { path, content: '# 报告\n\n正文。', engine: 'builtin' } }],
      content: '',
    });
    script = [pdfRound('auto.pdf'), { stopReason: 'end', content: '完成' }];
    (engine.deps.llm as any).calls = 0;
    const pdf = engine.startRun({ goal: 'auto 生成 pdf', workspaceId: wsAuto });
    await waitTerminal(pdf.runId);
    expect(readFileSync(join(autoDir, 'auto.pdf')).subarray(0, 5).toString('latin1')).toBe('%PDF-');
  });

  it('readonly 档：xlsx_write 不在工具集 → TOOL_NOT_FOUND，文件不落盘', async () => {
    script = [xlsxRound('ro-table.xlsx'), { stopReason: 'end', content: '只读区写不了' }];
    (engine.deps.llm as any).calls = 0;
    const ro = engine.startRun({ goal: '只读区生成 excel', workspaceId: wsReadonly });
    await waitTerminal(ro.runId);
    expect(existsSync(join(roDir, 'ro-table.xlsx'))).toBe(false);
    expect(eventStore.listByRun(ro.runId).map(e => e.type)).not.toContain('tool.approval_required');
    const toolMsg = (engine.deps.llm as any).reqs.at(-1).messages.find((m: any) => m.role === 'tool');
    expect(JSON.stringify(toolMsg?.content)).toContain('TOOL_NOT_FOUND');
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

  it('对话内授权只沿用到本对话，另一条对话和定时任务不继承', async () => {
    engine.clearSessionApprovalRules();
    const run = (path: string, sessionId: string, unattended = false) => {
      script = [fsWriteRound(path, '已复核'), { stopReason: 'end', content: '结束' }];
      (engine.deps.llm as any).calls = 0;
      return engine.startRun({ goal: '记录本轮结果', workspaceId: wsAsk, sessionId, unattended }).runId;
    };
    try {
      const first = run('allow.md', 'sess_a');
      await waitStatus(first, 'waiting_human');
      const [req] = engine.listPendingApprovals(first);
      expect(req.tool).toBe('fs_write');
      expect(engine.resolveApproval(first, req.approvalId, true, 'session')).toBe(true);
      await waitTerminal(first);
      const again = run('again.md', 'sess_a');
      await waitTerminal(again);
      expect(eventStore.listByRun(again).find(e => e.type === 'tool.approval_auto')?.payload.rule).toBe('session_always');
      expect(readFileSync(join(askDir, 'again.md'), 'utf8')).toBe('已复核');

      for (const session of ['sess_a', 'sess_b']) {
        const name = 'scheduled-' + session + '.md';
        const scheduled = run(name, session, true);
        await waitTerminal(scheduled);
        const events = eventStore.listByRun(scheduled);
        expect(events.some(e => e.type === 'tool.call_started' && e.toolName === 'fs_write')).toBe(true);
        expect(events.find(e => e.type === 'tool.approval_resolved')?.payload).toMatchObject({ approved: false, unattended: true });
        expect(existsSync(join(askDir, name))).toBe(false);
      }
      const other = run('other.md', 'sess_b');
      await waitStatus(other, 'waiting_human');
      const [pending] = engine.listPendingApprovals(other);
      expect(pending?.file).toBe('other.md');
      engine.resolveApproval(other, pending.approvalId, false);
      await waitTerminal(other);
      expect(existsSync(join(askDir, 'other.md'))).toBe(false);
    } finally { engine.clearSessionApprovalRules(); }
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
