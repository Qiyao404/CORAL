import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

/**
 * memory_review 必须人工批准（2026-12-04）。
 * 它的含义是"用户确认这条记忆属实"——等于替用户签字，不能由模型自己完成。
 * 此前它是 auto 档：约束只写在工具描述里，平台层没有任何校验。
 * 三处会被自动放行的地方都要堵：工作区 auto 档、"本会话总是允许"的记忆规则、现场没有人的运行。
 */

const tmp = mkdtempSync(join(tmpdir(), 'coral-memory-review-'));
// 验证工程关闭（脚本化桩对额外 LLM 调用敏感）
writeFileSync(join(tmp, 'run-budget.json'), JSON.stringify({ verificationEnabled: false }), 'utf-8');
process.env.DATABASE_PATH = join(tmp, 'runs.db');
process.env.MEMORY_DIR = join(tmp, 'memory');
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
const { platformConfig } = await import('../../services/config.js');
const { MemoryService } = await import('../../services/memory-service.js');
const { makeMemoryTools } = await import('../../tools/builtin/memory.js');
const { ToolRegistry } = await import('../../tools/registry.js');
const { toolOk } = await import('../../tools/types.js');

let engine: RunEngine;
let runStore: RunStore;
let eventStore: RunEventStore;
let wsAsk: string;
let wsAuto: string;
let workspaceSvc: import('../../services/workspace-service.js').WorkspaceService;
let memDir: string;

const askDir = join(wsDir, 'ask');
const autoDir = join(wsDir, 'auto');

/** 模型收到的全部请求（断言"模型看到了拒绝原因"用） */
let requests: any[] = [];
let script: Array<Partial<import('../../providers/types.js').ChatResponse>> = [];
function makeLLMFactory() {
  const self = {
    calls: 0,
    async chat(req: any) {
      self.calls++;
      requests.push(req);
      const item = script[self.calls - 1] ?? { content: '默认', stopReason: 'end' };
      return {
        content: item.content ?? '',
        toolCalls: item.toolCalls ?? [],
        usage: item.usage ?? { inputTokens: 10, outputTokens: 5 },
        stopReason: item.stopReason ?? 'end',
      } as any;
    },
    async complete() {
      return { content: '（测试摘要）' };
    },
  };
  return self as any;
}

beforeAll(async () => {
  for (const d of [wsDir, askDir, autoDir]) mkdirSync(d, { recursive: true });
  const skillsDir = join(tmp, 'skills');
  mkdirSync(skillsDir, { recursive: true });
  const skillRegistry = new FilesystemSkillRegistry(skillsDir);
  await skillRegistry.reloadAll();

  runStore = new RunStore();
  eventStore = new RunEventStore();
  workspaceSvc = new WorkspaceService();
  wsAsk = workspaceSvc.create({ name: 'ask 区', dir: askDir, permission: 'ask' }).id;
  wsAuto = workspaceSvc.create({ name: 'auto 区', dir: autoDir, permission: 'auto' }).id;

  engine = new RunEngine({
    llm: makeLLMFactory(),
    skillRegistry,
    skillExecutor: new SkillExecutor(skillRegistry),
    runStore,
    eventStore,
    checkpointStore: new CheckpointStore(),
  });
  memDir = platformConfig.memoryDir;
});
afterAll(() => {
  closeDb();
  rmSync(tmp, { recursive: true, force: true });
});

const UNREVIEWED = '<!-- trust: unreviewed -->\n\n# 偏好\n\n- 输出用表格，不用长段落\n';
const memPath = (name: string) => join(memDir, name);
const writeMemory = (name: string, text: string = UNREVIEWED) => {
  mkdirSync(memDir, { recursive: true });
  writeFileSync(memPath(name), text, 'utf-8');
};
const head = (name: string) => readFileSync(memPath(name), 'utf-8').slice(0, 200);
const body = (name: string) => readFileSync(memPath(name), 'utf-8');

const reviewRound = (id: string, name: string) => ({
  stopReason: 'tool_use' as const,
  toolCalls: [{ id, name: 'memory_review', input: { name } }],
  content: '',
});

const wait = (ms: number) => new Promise(r => setTimeout(r, ms));
async function waitTerminal(runId: string, timeoutMs = 3000): Promise<void> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const run = runStore.get(runId);
    if (run && ['completed', 'failed', 'cancelled'].includes(run.status)) return;
    await wait(30);
  }
}
async function waitStatus(runId: string, status: string, timeoutMs = 3000): Promise<void> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (runStore.get(runId)?.status === status) return;
    await wait(30);
  }
}
const eventsOf = (runId: string) => eventStore.listByRun(runId);
const approvalRequests = (runId: string) => eventsOf(runId).filter(e => e.type === 'tool.approval_required');
async function waitApprovalCount(runId: string, n: number, timeoutMs = 3000): Promise<void> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (approvalRequests(runId).length >= n) return;
    await wait(30);
  }
}
/** 起跑前只清请求记录与调用计数；脚本由各用例在调用前赋值（这里不能清 — 否则模型拿不到工具调用） */
function start(goal: string, input: Record<string, unknown> = {}) {
  requests = [];
  (engine.deps.llm as any).calls = 0;
  return engine.startRun({ goal, ...input } as any);
}

describe('memory_review — 工具声明', () => {
  it('审批位 + 必须人工确认（alwaysConfirm）', () => {
    const review = makeMemoryTools(new MemoryService(memDir), null as any, false).find(t => t.name === 'memory_review')!;
    expect(review.permission).toBe('approval');
    expect((review as any).alwaysConfirm).toBe(true);
  });

  it('注册期封缄：声明了 alwaysConfirm 却写成 auto → 按审批落档（声明只能更严）', () => {
    const reg = new ToolRegistry();
    reg.register({
      name: 'sign_off', description: 'x', inputSchema: { type: 'object' }, source: 'builtin',
      permission: 'auto', alwaysConfirm: true, invoke: async () => toolOk({}),
    } as any);
    expect(reg.get('sign_off')!.permission).toBe('approval');
  });
});

describe('memory_review — 走人工审批', () => {
  it('全局文件自动放行仍需人工确认记忆信任变更', async () => {
    writeMemory('manual.md');
    script = [reviewRound('global', 'manual.md'), { stopReason: 'end', content: '不改' }];
    workspaceSvc.setAutoApproveFiles(true);
    try {
      const { runId } = start('核查偏好', { workspaceId: wsAsk });
      await waitStatus(runId, 'waiting_human');
      const req = approvalRequests(runId)[0];
      expect(req.payload).toMatchObject({ tool: 'memory_review', alwaysConfirm: true });
      expect(engine.resolveApproval(runId, req.payload.approvalId, false)).toBe(true);
      await waitTerminal(runId);
      expect(head('manual.md')).toContain('trust: unreviewed');
    } finally {
      workspaceSvc.setAutoApproveFiles(false);
    }
  });

  it('auto 档工作区：仍然进人工审批；批准前文件不变，批准后才标为已审（正文不动）', async () => {
    writeMemory('auto-a.md');
    script = [reviewRound('c1', 'auto-a.md'), { stopReason: 'end', content: '已确认' }];
    const { runId } = start('确认这条偏好', { workspaceId: wsAuto });
    await waitStatus(runId, 'waiting_human');

    expect(head('auto-a.md')).not.toContain('trust: reviewed');
    const req = approvalRequests(runId).slice(-1)[0];
    expect(req.payload.tool).toBe('memory_review');
    expect(req.payload.alwaysConfirm).toBe(true);
    expect(req.payload.input).toEqual({ name: 'auto-a.md' });
    expect(engine.listPendingApprovals(runId)).toHaveLength(1);

    expect(engine.resolveApproval(runId, req.payload.approvalId, true)).toBe(true);
    await waitTerminal(runId);
    expect(runStore.get(runId)!.status).toBe('completed');
    expect(head('auto-a.md')).toContain('<!-- trust: reviewed -->');
    expect(head('auto-a.md')).not.toContain('trust: unreviewed');
    expect(body('auto-a.md')).toContain('- 输出用表格，不用长段落');
    expect(eventsOf(runId).filter(e => e.type === 'tool.approval_resolved')).toHaveLength(1);
  });

  it('拒绝 → 文件保持未审，模型看得到"未获批准"', async () => {
    writeMemory('auto-b.md');
    script = [reviewRound('c1', 'auto-b.md'), { stopReason: 'end', content: '用户没有确认，保持原样' }];
    const { runId } = start('别自作主张', { workspaceId: wsAuto });
    await waitStatus(runId, 'waiting_human');
    const req = approvalRequests(runId).slice(-1)[0];
    engine.resolveApproval(runId, req.payload.approvalId, false);
    await waitTerminal(runId);

    expect(runStore.get(runId)!.status).toBe('completed');
    expect(head('auto-b.md')).toContain('<!-- trust: unreviewed -->');
    expect(JSON.stringify(requests)).toContain('APPROVAL_DENIED');
  });

  it('没绑定工作区（纯聊天场景）也能走到人工审批——不是"无通道一律拒绝"', async () => {
    writeMemory('nows-a.md');
    script = [reviewRound('c1', 'nows-a.md'), { stopReason: 'end', content: '已确认' }];
    const { runId } = start('记住了我的偏好');
    await waitStatus(runId, 'waiting_human');
    const req = approvalRequests(runId).slice(-1)[0];
    expect(req.payload.tool).toBe('memory_review');
    expect(req.payload.workspace).toBeUndefined();
    engine.resolveApproval(runId, req.payload.approvalId, true);
    await waitTerminal(runId);
    expect(runStore.get(runId)!.status).toBe('completed');
    expect(head('nows-a.md')).toContain('<!-- trust: reviewed -->');
  });

  it('"本会话总是允许"对它无效：带 scope=session 批准后，第二次调用仍然要人点头', async () => {
    engine.clearSessionApprovalRules();
    writeMemory('s-1.md');
    writeMemory('s-2.md');
    script = [reviewRound('c1', 's-1.md'), reviewRound('c2', 's-2.md'), { stopReason: 'end', content: '两条都确认了' }];
    const { runId } = start('确认两条', { workspaceId: wsAsk });
    await waitStatus(runId, 'waiting_human');
    const [req1] = approvalRequests(runId).slice(-1);
    expect(engine.resolveApproval(runId, req1.payload.approvalId, true, 'session')).toBe(true);

    // 第二次调用：必须再进人工审批，不能被"总是允许"自动放行
    await waitApprovalCount(runId, 2);
    expect(runStore.get(runId)!.status).toBe('waiting_human');
    expect(eventsOf(runId).map(e => e.type)).not.toContain('tool.approval_auto');
    const [req2] = approvalRequests(runId).slice(-1);
    expect(req2.payload.approvalId).not.toBe(req1.payload.approvalId);
    expect(head('s-2.md')).not.toContain('trust: reviewed'); // 人还没点头，第二条不能被标

    engine.resolveApproval(runId, req2.payload.approvalId, true);
    await waitTerminal(runId);
    expect(head('s-1.md')).toContain('<!-- trust: reviewed -->');
    expect(head('s-2.md')).toContain('<!-- trust: reviewed -->');
    // 规则没有被记住
    expect(engine.clearSessionApprovalRules()).toBe(0);
  });

  it('即使规则表里已经有它的"总是允许"（比如别的路径写进去的），仍然要人工审批 — 判定点自己把门', async () => {
    engine.clearSessionApprovalRules();
    // 直接往规则表里塞一条（私有字段，仅测试用）：模拟规则已经存在的情形
    (engine as any).sessionApprovalRules.add(`${wsAuto}:memory_review`);
    writeMemory('s-3.md');
    script = [reviewRound('c1', 's-3.md'), { stopReason: 'end', content: '已确认' }];
    const { runId } = start('规则表里已有它的名字', { workspaceId: wsAuto });
    await waitStatus(runId, 'waiting_human');

    expect(approvalRequests(runId)).toHaveLength(1);
    expect(eventsOf(runId).map(e => e.type)).not.toContain('tool.approval_auto');
    expect(head('s-3.md')).toContain('<!-- trust: unreviewed -->');
    const [req] = approvalRequests(runId).slice(-1);
    engine.resolveApproval(runId, req.payload.approvalId, true);
    await waitTerminal(runId);
    expect(head('s-3.md')).toContain('<!-- trust: reviewed -->');
    engine.clearSessionApprovalRules();
  });

  it('无人值守运行：按"未获批准"即时落定并留痕，任务照常结束（不挂起）', async () => {
    writeMemory('u-1.md');
    script = [reviewRound('c1', 'u-1.md'), { stopReason: 'end', content: '没人确认，跳过' }];
    const { runId } = start('定时整理记忆', { workspaceId: wsAuto, unattended: true });
    await waitTerminal(runId);

    expect(runStore.get(runId)!.status).toBe('completed');
    expect(eventsOf(runId).map(e => e.type)).not.toContain('tool.approval_required');
    const resolved = eventsOf(runId).filter(e => e.type === 'tool.approval_resolved');
    expect(resolved).toHaveLength(1);
    expect(resolved[0].payload).toMatchObject({ approved: false, unattended: true, tool: 'memory_review' });
    expect(head('u-1.md')).toContain('<!-- trust: unreviewed -->');
  });

  it('评测 / 自动化会话（没带 unattended 标记）：同样即时落定，不会卡在等待审批上', async () => {
    writeMemory('eval-1.md');
    script = [reviewRound('c1', 'eval-1.md'), { stopReason: 'end', content: '评测里没人确认' }];
    const { runId } = start('评测任务', { sessionId: 'gaia-eval-review' });
    await waitTerminal(runId);

    expect(runStore.get(runId)!.status).toBe('completed');
    expect(eventsOf(runId).map(e => e.type)).not.toContain('tool.approval_required');
    // 模型确实发起了这次调用（不是空跑），并且看到的是"未获批准"
    expect(requests.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(requests)).toContain('APPROVAL_DENIED');
    const resolved = eventsOf(runId).filter(e => e.type === 'tool.approval_resolved');
    expect(resolved).toHaveLength(1);
    expect(resolved[0].payload).toMatchObject({ approved: false, unattended: true, tool: 'memory_review' });
    expect(head('eval-1.md')).toContain('<!-- trust: unreviewed -->');
  });
});
