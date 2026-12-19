import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, utimesSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const tmp = mkdtempSync(join(tmpdir(), 'coral-runeng-'));
process.env.DATABASE_PATH = join(tmp, 'runs.db');
process.env.RUN_MAX_STEPS = '10';
process.env.RUN_MAX_TOKENS = '1000000';

const { RunEngine } = await import('../../kernel/run-engine.js');
const { RunStore, newRunId } = await import('../../store/run-store.js');
const { RunEventStore } = await import('../../store/run-event-store.js');
const { CheckpointStore } = await import('../../store/checkpoint-store.js');
const { FilesystemSkillRegistry } = await import('../../skill-runtime/filesystem-registry.js');
const { SkillExecutor } = await import('../../skill-runtime/skill-executor.js');
const { closeDb, taskStore } = await import('../../store/index.js');
const { getDb } = await import('../../store/db.js');
const { eventBus } = await import('../../event/event-bus.js');
import type { ChatRequest, ChatResponse } from '../../providers/types.js';

let engine: RunEngine;
let runStore: RunStore;
let eventStore: RunEventStore;
let checkpointStore: CheckpointStore;

beforeAll(async () => {
  // 空 skills 目录（技能工具为空集，聚焦 run 生命周期）
  const skillsDir = join(tmp, 'skills');
  mkdirSync(skillsDir, { recursive: true });
  const skillRegistry = new FilesystemSkillRegistry(skillsDir);
  await skillRegistry.reloadAll();
  const skillExecutor = new SkillExecutor(skillRegistry);

  runStore = new RunStore();
  eventStore = new RunEventStore();
  checkpointStore = new CheckpointStore();
});
afterAll(() => {
  closeDb();
  rmSync(tmp, { recursive: true, force: true });
});

/** 脚本化 LLM（与 agent-loop 测试同风格） */
function makeLLM(script: Array<Partial<ChatResponse> | Error | ((req: ChatRequest, callNo: number) => Partial<ChatResponse>)>) {
  return {
    calls: [] as ChatRequest[],
    async chat(req: ChatRequest): Promise<ChatResponse> {
      this.calls.push(req);
      const item = script[this.calls.length - 1] ?? { content: '默认回答', stopReason: 'end' };
      if (item instanceof Error) throw item;
      const r = typeof item === 'function' ? item(req, this.calls.length - 1) : item;
      return {
        content: r.content ?? '',
        toolCalls: r.toolCalls ?? [],
        usage: r.usage ?? { inputTokens: 10, outputTokens: 5 },
        stopReason: r.stopReason ?? 'end',
      };
    },
    async complete(messages: any[]): Promise<{ content: string }> {
      return { content: `（测试摘要器）收到 ${messages.length} 条消息` };
    },
  };
}

class HangingLLM {
  async chat(_req: any): Promise<any> {
    await new Promise((_, rej) => {
      const sig = _req.signal;
      const onAbort = () => { const e = new Error('aborted'); e.name = 'AbortError'; rej(e); };
      if (sig?.aborted) onAbort(); else sig?.addEventListener('abort', onAbort, { once: true });
    });
    throw new Error('unreachable');
  }
  async complete(): Promise<{ content: string }> { return { content: 's' }; }
}

function newEngine(llm: any): RunEngine {
  const skillsDir = join(tmp, 'skills');
  const skillRegistry = new FilesystemSkillRegistry(skillsDir);
  const skillExecutor = new SkillExecutor(skillRegistry);
  return new RunEngine({
    llm,
    skillRegistry,
    skillExecutor,
    runStore,
    eventStore,
    checkpointStore,
  });
}

const wait = (ms: number) => new Promise(r => setTimeout(r, ms));
async function waitStatus(runId: string, status: string, timeoutMs = 5000): Promise<void> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (runStore.get(runId)?.status === status) return;
    await wait(30);
  }
}
async function waitTerminal(runId: string, timeoutMs = 5000): Promise<void> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const run = runStore.get(runId);
    // run 消失（已删除）同样视为收敛
    if (!run || ['completed', 'failed', 'cancelled'].includes(run.status)) return;
    await wait(30);
  }
}

describe('RunEngine — Free 模式全链路（M1-5）', () => {
  it('暂停保留最后一批正文，续跑按指定任务恢复，不携带思考流或子代理输出', async () => {
    let started!: () => void;
    const ready = new Promise<void>(resolve => { started = resolve; });
    const llm = new HangingLLM();
    const engine = newEngine(Object.assign(llm, {
      chatStream(req: ChatRequest, delta: (s: string) => void, thought: (s: string) => void) {
        delta('已完成甲部分');
        thought('内部草稿');
        started();
        return llm.chat(req);
      },
    }));
    const sessionId = 'pause-resume';
    const { runId } = engine.startRun({ goal: '原始任务甲乙', sessionId });
    await ready;
    expect(engine.cancelRun(runId).cancelled).toBe(true);
    await wait(60);
    expect(engine.getRunDetail(runId)?.run.final_content).toBe('已完成甲部分');
    const next = makeLLM([{ content: '整合甲乙' }]);
    const r = newEngine(next).startRun({ sessionId, goal: '继续任务', followUp: { runId, action: 'continue' } });
    await waitTerminal(r.runId);
    const input = JSON.stringify(next.calls[0].messages);
    expect(input).toContain('原始任务甲乙');
    expect(input).toContain('已完成甲部分');
    expect(input).not.toContain('内部草稿');
    expect(runStore.get(r.runId)?.final_content).toBe('整合甲乙');
    expect(eventStore.listByRun(r.runId)[0].payload.taskGoal).toBe('原始任务甲乙');
  });

  it('上传和引用只接受工作区内的文件，续接时文件名单保留在事件和模型请求里', async () => {
    const { WorkspaceService } = await import('../../services/workspace-service.js');
    const dir = mkdtempSync(join(tmp, 'work-'));
    const workspaceId = new WorkspaceService().create({ name: '资料', dir, permission: 'readonly' }).id;
    const files = ['季度 报表.csv'];
    writeFileSync(join(dir, files[0]), '数据');
    const sessionId = 'follow-files';
    const llm = makeLLM([{ content: '数据已读' }, { content: '完成修订' }]);
    const engine = newEngine(llm);
    expect(() => engine.startRun({ sessionId, workspaceId, files: ['../other.md'], goal: '查看' })).toThrow(/工作区/);
    const source = engine.startRun({ sessionId, workspaceId, files, goal: '查看' });
    await waitTerminal(source.runId);
    expect(eventStore.listByRun(source.runId)[0].payload.files).toEqual(files);
    const edited = engine.startRun({ sessionId, goal: '按新要求做', followUp: { runId: source.runId, action: 'revise' } });
    await waitTerminal(edited.runId);
    expect(eventStore.listByRun(edited.runId)[0].payload.files).toEqual(files);
    expect(JSON.stringify(llm.calls[1])).toContain(files[0]);
  });

  it('首个检查点前意外中断，修订保留来源继承的前文，不读取后续轮次', async () => {
    const sessionId = 'edit-before-checkpoint';
    const llm = makeLLM([{ content: '已核对资料甲' }, { content: '后续另一轮' }, { content: '完成修订' }]);
    const engine = newEngine(llm);
    const first = engine.startRun({ sessionId, goal: '先核对资料' });
    await waitTerminal(first.runId);
    const runId = 'interrupted-before-first-step';
    runStore.insert({ id: runId, sessionId, goal: '写错的要求', mode: 'free' });
    eventStore.insert({ runId, seq: 1, type: 'run.created' });
    eventStore.insert({ runId, seq: 2, type: 'run.started', payload: { continuedFrom: first.runId } });
    runStore.update(runId, { status: 'failed' });
    expect(checkpointStore.listByRun(runId)).toHaveLength(0);
    const later = engine.startRun({ sessionId, goal: '另一个不相干的要求' });
    await waitTerminal(later.runId);
    const edited = engine.startRun({ sessionId, goal: '按新要求做', followUp: { runId, action: 'revise' } });
    await waitTerminal(edited.runId);
    const context = JSON.stringify(llm.calls[2].messages);
    expect(context).toContain('已核对资料甲');
    expect(context).not.toContain('写错的要求');
    expect(context).not.toContain('另一个不相干的要求');
  });

  it('修改已完成的提问保留有效成果，不再将旧提问作为用户要求', async () => {
    const llm = makeLLM([{ content: '已经核对资料甲' }, { content: '新结论' }]);
    const engine = newEngine(llm);
    const sessionId = 'edit-success';
    const old = engine.startRun({ sessionId, goal: '错误要求甲' });
    await waitTerminal(old.runId);
    expect(runStore.get(old.runId)?.status).toBe('completed');
    const fresh = engine.startRun({ sessionId, goal: '修订要求乙', followUp: { runId: old.runId, action: 'revise' } });
    await waitTerminal(fresh.runId);
    const req = llm.calls[1];
    expect(req.messages.some(m => m.content.includes('已经核对资料甲'))).toBe(true);
    expect(req.messages.some(m => m.role === 'user' && m.content.includes('错误要求甲'))).toBe(false);
    expect(req.messages.some(m => m.role === 'user' && m.content.includes('修订要求乙'))).toBe(true);
    expect(runStore.get(old.runId)?.final_content).toBe('已经核对资料甲');
    expect(runStore.get(fresh.runId)?.parent_run_id).toBe(old.runId);
  });

  it('运行中修改先校验来源，再取消原任务，隔离其他会话', async () => {
    const engine = newEngine(new HangingLLM());
    const sessionId = 'edit-running';
    const { runId } = engine.startRun({ goal: '等待修改', sessionId });
    await waitStatus(runId, 'running');
    const followUp = { runId, action: 'revise' as const };
    expect(() => engine.startRun({ goal: '错误来源', sessionId: 'different', followUp })).toThrow();
    expect(runStore.get(runId)?.status).toBe('running');
    const fresh = engine.startRun({ goal: '按新要求执行', sessionId, followUp });
    expect(runStore.get(runId)?.status).toBe('cancelled');
    expect(engine.cancelRun(fresh.runId).cancelled).toBe(true);
  });

  it('阶段汇报单独记录，自动继续并只交付整合答案', async () => {
    const llm = makeLLM([{ content: '已核对第一项' }, { content: '最终整合两项' }]);
    const engine = newEngine(llm);
    const { runId } = engine.startRun({ goal: '查两项数据', sessionId: 'stage-progress' });
    expect(engine.requestReport(runId).ok).toBe(true);
    await waitTerminal(runId);
    expect(llm.calls[0].tools ?? []).toHaveLength(0);
    expect(llm.calls[1].messages.some(m => m.content === '已核对第一项')).toBe(true);
    const events = eventStore.listByRun(runId);
    expect(events.filter(e => e.type === 'loop.progress_report').map(e => e.payload.text)).toEqual(['已核对第一项']);
    expect(events.filter(e => e.type === 'run.completed')).toHaveLength(1);
    expect(runStore.get(runId)?.final_content).toBe('最终整合两项');
  });
  it('happy path：run 生命周期 + 三表持久化 + 事件总线桥接', async () => {
    const llm = makeLLM([
      { stopReason: 'tool_use', toolCalls: [{ id: 'c1', name: 'todo_write', input: { todos: [{ content: '第一步', status: 'in_progress' }] } }], content: '' },
      { stopReason: 'end', content: '最终回答：一切就绪' },
    ]);
    engine = newEngine(llm);
    const busEvents: any[] = [];
    eventBus.on('*', e => { if (e.taskId?.startsWith('r_')) busEvents.push(e); });

    const { runId } = engine.startRun({ goal: '做点事', sessionId: 'sess-1' });
    await waitTerminal(runId);

    const run = runStore.get(runId)!;
    expect(run.status).toBe('completed');
    expect(run.end_reason).toBe('final_answer');
    expect(run.final_content).toBe('最终回答：一切就绪');
    expect(run.session_id).toBe('sess-1');
    expect(run.tokens_in).toBe(20);
    expect(run.mode).toBe('free');
    expect(run.completed_at).toBeTruthy();

    // 事件表：run.created/started → loop.step_started → tool.call_* → todo.updated → run.completed，seq 单调
    // （run.completed 之后可能跟着收尾蒸馏的计时事件 — 与落库存在竞态，过滤后再看终态事件）
    const events = eventStore.listByRun(runId);
    const types = events.map(e => e.type);
    expect(types[0]).toBe('run.created');
    expect(types).toContain('run.started');
    expect(types).toContain('loop.step_started');
    expect(types).toContain('tool.call_completed');
    expect(types).toContain('todo.updated');
    expect(types.filter(t => t !== 'memory.distill_timing').at(-1)).toBe('run.completed');
    const seqs = events.map(e => e.seq);
    expect([...seqs].sort((a, b) => a - b)).toEqual(seqs);

    // 每步 checkpoint 落库（元数据 + state 可取回）
    const cps = checkpointStore.listByRun(runId);
    expect(cps.length).toBeGreaterThanOrEqual(2);
    expect(cps[0].kind).toBe('loop_step');
    const state = checkpointStore.get(runId, cps[0].seq)!;
    expect(state.messages?.length).toBeGreaterThan(0);

    // 事件总线收到桥接（taskId=runId 路由）
    expect(busEvents.some(e => e.type === 'run.completed' && e.taskId === runId)).toBe(true);
    const live = busEvents.find(e => e.type === 'run.completed' && e.taskId === runId);
    const saved = events.find(e => e.type === 'run.completed')!;
    expect(live.payload.__runEventId).toBe(saved.eventId);
    expect(live.payload.__runSeq).toBe(saved.seq);

    // 预算默认来自配置（RUN_MAX_STEPS=10）
    expect(run.budget?.maxSteps).toBe(10);
  });

  it('预算耗尽：maxSteps=1 → completed + end_reason budget_exceeded + 事件', async () => {
    const toolRound = () => ({ stopReason: 'tool_use' as const, toolCalls: [{ id: 'c', name: 'todo_write', input: { todos: [{ content: 'x', status: 'pending' }] } }], content: '' });
    const llm = makeLLM([toolRound(), { stopReason: 'end', content: '预算总结' }]);
    engine = newEngine(llm);

    const { runId } = engine.startRun({ goal: 'g', budget: { maxSteps: 1 } });
    await waitTerminal(runId);

    const run = runStore.get(runId)!;
    expect(run.status).toBe('completed');
    expect(run.end_reason).toBe('budget_exceeded');
    expect(run.final_content).toBe('预算总结');
    expect(eventStore.listByRun(runId).map(e => e.type)).toContain('run.budget_exceeded');
  });

  it('取消：挂起中的 run 被 cancelRun 中止 → cancelled + run.cancelled 事件', async () => {
    const llm = makeLLM([
      new Promise(() => {}) as any, // 永不返回（挂起）— 不会被消费到
      { stopReason: 'end', content: 'x' },
    ]);
    // 用「等待取消信号」的实现替代
    llm.chat = async (req: any) => {
      await new Promise((_, rej) => {
        req.signal?.addEventListener('abort', () => {
          const e = new Error('aborted');
          e.name = 'AbortError';
          rej(e);
        });
      });
      throw new Error('unreachable');
    };
    engine = newEngine(llm);

    const { runId } = engine.startRun({ goal: '长任务' });
    await wait(100); // 等 running
    expect(runStore.get(runId)!.status).toBe('running');

    const r = engine.cancelRun(runId);
    expect(r.ok).toBe(true);
    await waitTerminal(runId);

    const run = runStore.get(runId)!;
    expect(run.status).toBe('cancelled');
    expect(run.end_reason).toBe('cancelled');
    const types = eventStore.listByRun(runId).map(e => e.type);
    expect(types).toContain('run.cancelled');
    expect(types).not.toContain('run.failed');

    // 幂等：再次取消返回终态提示
    expect(engine.cancelRun(runId).message).toContain('终态');
  });

  it('goal 校验与 session 过滤 / afterSeq 增量分页', async () => {
    engine = newEngine(makeLLM([{ stopReason: 'end', content: 'ok' }]));

    expect(() => engine.startRun({ goal: '' })).toThrow(/缺少 goal/);
    expect(() => engine.startRun({ goal: 'x'.repeat(10001) })).toThrow(/过长/);

    const { runId } = engine.startRun({ goal: 'sess 查询', sessionId: 'sess-A' });
    await waitTerminal(runId);
    const { runId: r2 } = engine.startRun({ goal: '另一个', sessionId: 'sess-B' });
    await waitTerminal(r2);

    const inA = runStore.list({ sessionId: 'sess-A' });
    expect(inA.total).toBe(1);
    expect(inA.items[0].id).toBe(runId);

    // afterSeq 游标：先拿全量，再从中间拉
    const all = eventStore.listByRun(runId);
    const half = Math.floor(all.length / 2);
    const after = eventStore.listByRun(runId, all[half].seq);
    expect(after[0].seq).toBe(all[half].seq + 1);
    expect(after.length).toBe(all.length - half - 1);
  });

  it('同会话多轮对话：第二轮回合携带第一轮完整历史（checkpoint 续接）', async () => {
    // 第一轮：工具调用 + 最终回答，落 checkpoint
    engine = newEngine(makeLLM([
      { stopReason: 'tool_use', toolCalls: [{ id: 'c1', name: 'todo_write', input: { todos: [{ content: '第一步', status: 'completed' }] } }], content: '' },
      { stopReason: 'end', content: '第一轮结论：答案是 42' },
    ]));
    const first = engine.startRun({ goal: '第一个问题', sessionId: 'sess-multi' });
    await waitTerminal(first.runId);

    // 第二轮：continueSession — LLM 应收到第一轮的完整消息历史
    const seen: any[] = [];
    const llm2 = makeLLM([{ stopReason: 'end', content: '第二轮回答' }]);
    llm2.chat = async function (req: any) {
      this.calls.push(req);
      seen.push(req.messages.map((m: any) => `${m.role}:${(m.content || '').slice(0, 20)}`).join('|'));
      const item = script2[this.calls.length - 1] ?? { content: '默认', stopReason: 'end' };
      return {
        content: item.content ?? '',
        toolCalls: item.toolCalls ?? [],
        usage: item.usage ?? { inputTokens: 10, outputTokens: 5 },
        stopReason: item.stopReason ?? 'end',
      };
    };
    const script2: any[] = [{ stopReason: 'end', content: '第二轮：结合你说的 42，补充如下' }];
    // makeLLM 的闭包 script 引用旧数组 — 直接重建一个干净 engine
    const engine2 = newEngine({
      calls: 0,
      async chat(req: any) {
        (this as any).calls++;
        seen.push(req.messages.map((m: any) => `${m.role}:${(m.content || m.toolCalls ? m.content || '[toolCalls]' : '').toString().slice(0, 24)}`).join(' | '));
        return { content: '第二轮：结合你说的 42，补充如下', toolCalls: [], usage: { inputTokens: 10, outputTokens: 5 }, stopReason: 'end' as const };
      },
      async complete() { return { content: '摘要' }; },
    } as any);
    const second = engine2.startRun({ goal: '第二个问题', sessionId: 'sess-multi', continueSession: true });
    await waitTerminal(second.runId);

    // 断言：第二轮 LLM 请求里包含第一轮的 goal 与最终回答（多轮上下文真实续上）
    const flat = seen.join('\n');
    expect(flat).toContain('user:第一个问题');
    expect(flat).toContain('assistant:第一轮结论：答案是 42');
    expect(flat).toContain('user:第二个问题');

    // run.started 事件带 continuedFrom
    const started = eventStore.listByRun(second.runId).find(e => e.type === 'run.started');
    expect(started?.payload.continuedFrom).toBe(first.runId);

    // 不带 continueSession 的第三轮：不携带历史（独立 run）
    const seen3: string[] = [];
    const engine3 = newEngine({
      async chat(req: any) {
        seen3.push(req.messages.map((m: any) => m.role + ':' + (m.content || '').slice(0, 10)).join('|'));
        return { content: '独立回答', toolCalls: [], usage: { inputTokens: 1, outputTokens: 1 }, stopReason: 'end' as const };
      },
      async complete() { return { content: 's' }; },
    } as any);
    const third = engine3.startRun({ goal: '独立问题', sessionId: 'sess-multi' });
    await waitTerminal(third.runId);
    expect(seen3.join('\n')).not.toContain('第一个问题');
  });

  it('删除 run / 删除会话：事件与检查点级联清除（用户反馈 #1）', async () => {
    engine = newEngine(makeLLM([{ stopReason: 'end', content: 'ok' }]));
    const { runId } = engine.startRun({ goal: '待删除', sessionId: 'sess-del' });
    await waitTerminal(runId);
    expect(eventStore.countByRun(runId)).toBeGreaterThan(0);

    expect(engine.deleteRun(runId).ok).toBe(true);
    expect(runStore.get(runId)).toBeNull();
    expect(eventStore.countByRun(runId)).toBe(0);       // 级联清空
    expect(checkpointStore.listByRun(runId)).toHaveLength(0);

    // 会话级删除
    const a = engine.startRun({ goal: '会话任务1', sessionId: 'sess-del2' });
    const b = engine.startRun({ goal: '会话任务2', sessionId: 'sess-del2' });
    await waitTerminal(a.runId);
    await waitTerminal(b.runId);
    expect(engine.deleteSession('sess-del2')).toBe(2);
    expect(runStore.get(a.runId)).toBeNull();
    expect(runStore.get(b.runId)).toBeNull();

    // 运行中的 run 删除 → 先取消再删
    engine = newEngine(new HangingLLM());
    const { runId: hangId } = engine.startRun({ goal: '挂起' });
    await waitStatus(hangId, 'running');
    expect(engine.deleteRun(hangId).ok).toBe(true);
    await waitTerminal(hangId);
    expect(runStore.get(hangId)).toBeNull();
  });

  it('getRunDetail：run + events + checkpoints 组合', async () => {
    engine = newEngine(makeLLM([{ stopReason: 'end', content: 'detail' }]));
    const { runId } = engine.startRun({ goal: '详情' });
    await waitTerminal(runId);

    const detail = engine.getRunDetail(runId)!;
    expect(detail.run.id).toBe(runId);
    expect(detail.events.length).toBeGreaterThan(0);
    expect(detail.checkpoints.length).toBeGreaterThan(0);
    expect(engine.getRunDetail(newRunId())).toBeNull();
  });
});


describe('REG-04/15 回归：checkpoint 不含悬空 toolCalls 与部分应答组', () => {
  it('取消发生在工具执行中 → 全部 checkpoint 的 assistant(toolCalls) 组完整', async () => {
    const ac = new AbortController();
    const llm = makeLLM([
      { stopReason: 'tool_use', toolCalls: [{ id: 'c1', name: 'slow', input: {} }], content: '' },
    ]);
    const slowTool = {
      name: 'slow', description: '', inputSchema: { type: 'object' }, source: 'builtin' as const, permission: 'auto' as const,
      invoke: async () => { await new Promise(r => setTimeout(r, 3000)); return { ok: true, data: {} }; },
    };
    setTimeout(() => ac.abort(), 50);
    const { AgentLoop } = await import('../../kernel/agent-loop.js');
    const checkpoints: any[] = [];
    const loop = new AgentLoop(llm, {
      runId: 'r_reg04', agentId: 'main', goal: '取消测试',
      tools: [slowTool], budget: { maxSteps: 5, maxTokens: 100000 },
      signal: ac.signal, onEvent: () => {},
      saveCheckpoint: cp => checkpoints.push(cp),
    });
    const r = await loop.run();
    expect(r.status).toBe('cancelled');
    assertGroupsComplete(checkpoints);
  });

  it('REG-15：多工具块 [A,B] 中 B 执行后取消 → 部分应答组 [assistant(A,B), tool(A)] 整组修剪', async () => {
    const ac = new AbortController();
    const llm = makeLLM([
      { stopReason: 'tool_use', toolCalls: [
        { id: 'x1', name: 'echoAbort', input: {} },
        { id: 'x2', name: 'echoAbort', input: {} },
      ], content: '' },
    ]);
    const checkpoints: any[] = [];
    const { AgentLoop } = await import('../../kernel/agent-loop.js');
    const loop = new AgentLoop(llm, {
      runId: 'r_reg15', agentId: 'main', goal: '部分组测试',
      tools: [{
        name: 'echoAbort', description: '', inputSchema: { type: 'object' }, source: 'builtin' as const, permission: 'auto' as const,
        invoke: async () => { ac.abort(); return { ok: true, data: { done: 1 } }; },
      }],
      budget: { maxSteps: 3, maxTokens: 100000 },
      signal: ac.signal, onEvent: () => {},
      saveCheckpoint: cp => checkpoints.push(cp),
    });
    const r = await loop.run();
    expect(r.status).toBe('cancelled');
    assertGroupsComplete(checkpoints);
  });

  function assertGroupsComplete(checkpoints: any[]): void {
    for (const cp of checkpoints) {
      const msgs = cp.state.messages;
      for (let i = 0; i < msgs.length; i++) {
        const m = msgs[i];
        if (m.role === 'assistant' && m.toolCalls?.length) {
          const answered = m.toolCalls.filter((c: any) =>
            msgs.slice(i + 1).some(x => x.role === 'tool' && x.toolCallId === c.id)
          );
          // 组完整性：全部有结果（完整组）或全部没有（残组被整组修剪）— 不允许部分
          expect(answered.length === m.toolCalls.length || answered.length === 0).toBe(true);
        }
      }
    }
  }
});

it('验收优先收集本轮深层产物及最新写入文件', async () => {
  const ws = join(tmp, 'artifact-priority');
  mkdirSync(join(ws, 'a', 'b', 'c'), { recursive: true });
  for (let i = 0; i < 55; i++) {
    const file = join(ws, 'old-' + i + '.md');
    writeFileSync(file, 'old');
    utimesSync(file, 1000, 1000);
  }
  writeFileSync(join(ws, 'a/b/c/tracked.md'), 'tracked');
  writeFileSync(join(ws, 'z-new.md'), 'new');
  const engine = newEngine(makeLLM([]));
  const runId = newRunId();
  runStore.insert({ id: runId, goal: '验收', mode: 'free' });
  eventStore.insert({ runId, seq: 1, type: 'artifact', payload: { rel: 'a/b/c/tracked.md' } });
  const artifacts = await engine['workspaceArtifacts'](ws, runId);
  expect(artifacts[0]).toMatchObject({ rel: 'a/b/c/tracked.md', content: 'tracked' });
  expect(artifacts).toContainEqual(expect.objectContaining({ rel: 'z-new.md', content: 'new' }));
  expect(artifacts).toHaveLength(50);
});

// ─── 用量与收尾打点（run.usage / memory.distill_timing / habit.distill_timing）───
describe('RunEngine — 用量与收尾打点', () => {
  const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
  async function waitUntil(pred: () => boolean, timeoutMs = 4000): Promise<void> {
    const until = Date.now() + timeoutMs;
    while (Date.now() < until) {
      if (pred()) return;
      await sleep(25);
    }
    throw new Error('waitUntil 超时');
  }

  it('run.usage：收尾时汇总全 run 用量，hitRate = cachedTokens / tokensIn', async () => {
    const toolRound = {
      stopReason: 'tool_use' as const,
      toolCalls: [{ id: 'c1', name: 'todo_write', input: { todos: [{ content: 'x', status: 'pending' }] } }],
      content: '',
      usage: { inputTokens: 100, outputTokens: 20, cachedTokens: 80 },
    };
    const llm = makeLLM([toolRound, { stopReason: 'end', content: '最终回答', usage: { inputTokens: 100, outputTokens: 20, cachedTokens: 60 } }]);
    engine = newEngine(llm);
    const { runId } = engine.startRun({ goal: '用量打点' });
    await waitTerminal(runId);
    await waitUntil(() => eventStore.listByRun(runId).some(e => e.type === 'run.usage'));

    const ev = eventStore.listByRun(runId).find(e => e.type === 'run.usage')!;
    // 主循环 2 次调用：tokensIn 200 / tokensOut 40 / cached 140 → hitRate 0.7
    expect(ev.payload).toMatchObject({ runId, tokensIn: 200, tokensOut: 40, cachedTokens: 140, hitRate: 0.7 });
  });

  it('run.usage：响应无缓存数据 → cachedTokens 不带值、无 hitRate', async () => {
    const llm = makeLLM([{ stopReason: 'end', content: 'ok' }]);
    engine = newEngine(llm);
    const { runId } = engine.startRun({ goal: '无缓存数据' });
    await waitTerminal(runId);
    await waitUntil(() => eventStore.listByRun(runId).some(e => e.type === 'run.usage'));

    const ev = eventStore.listByRun(runId).find(e => e.type === 'run.usage')!;
    expect(ev.payload.tokensIn).toBe(10);
    expect(ev.payload.tokensOut).toBe(5);
    expect(ev.payload.cachedTokens).toBeUndefined();
    expect(ev.payload.hitRate).toBeUndefined();
  });

  it('memory.distill_timing：记忆蒸馏完成后发出，ms 非负、ok=true', async () => {
    const llm = makeLLM([{ stopReason: 'end', content: '好的' }]);
    engine = newEngine(llm);
    const { runId } = engine.startRun({ goal: '蒸馏计时', sessionId: 'sess_distill_timing' });
    await waitTerminal(runId);
    await waitUntil(() => eventStore.listByRun(runId).some(e => e.type === 'memory.distill_timing'));

    const ev = eventStore.listByRun(runId).find(e => e.type === 'memory.distill_timing')!;
    expect(typeof ev.payload.ms).toBe('number');
    expect(ev.payload.ms).toBeGreaterThanOrEqual(0);
    expect(ev.payload.ok).toBe(true);
  });

  it('habit.distill_timing：习惯蒸馏（fire-and-forget）完成后发出，ms 非负、ok=true', async () => {
    const llm = makeLLM([{ stopReason: 'end', content: 'ok' }]);
    engine = newEngine(llm);
    (engine as any).habits.observationsSinceLastDistill = () => 20;
    (engine as any).habits.distill = async () => ({ created: 0, reinforced: 0, decayed: 0, removed: 0, promotedReady: [] });
    const { runId } = engine.startRun({ goal: '习惯计时', sessionId: 'sess_habit_timing' });
    await waitTerminal(runId);
    await waitUntil(() => eventStore.listByRun(runId).some(e => e.type === 'habit.distill_timing'));

    const ev = eventStore.listByRun(runId).find(e => e.type === 'habit.distill_timing')!;
    expect(ev.payload.ms).toBeGreaterThanOrEqual(0);
    expect(ev.payload.ok).toBe(true);
  });

  it('habit.distill_timing：习惯蒸馏抛错 → ok=false，不影响 run 终态', async () => {
    const llm = makeLLM([{ stopReason: 'end', content: 'ok' }]);
    engine = newEngine(llm);
    (engine as any).habits.observationsSinceLastDistill = () => 20;
    (engine as any).habits.distill = async () => { throw new Error('习惯蒸馏失败'); };
    const { runId } = engine.startRun({ goal: '习惯失败', sessionId: 'sess_habit_fail' });
    await waitTerminal(runId);
    await waitUntil(() => eventStore.listByRun(runId).some(e => e.type === 'habit.distill_timing'));

    const ev = eventStore.listByRun(runId).find(e => e.type === 'habit.distill_timing')!;
    expect(ev.payload.ok).toBe(false);
    expect(runStore.get(runId)!.status).toBe('completed');
  });
});
