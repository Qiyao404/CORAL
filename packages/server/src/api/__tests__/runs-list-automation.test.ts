import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import Fastify from 'fastify';

/**
 * 运行列表给每个运行带上"是否属于自动化会话"的标记（automation_session）。
 * 对话页据此决定打开时自动选中哪个会话：评测 / 基准共用一个会话，若被自动选中，
 * 用户接着输入的新任务会按"续接"发起——把最近一道评测题的完整过程带进新任务。
 * 规则只有服务端一个出处（与"评测会话不写记忆"同一条判定），前端不另写一份。
 */

const tmp = mkdtempSync(join(tmpdir(), 'coral-runs-list-'));
process.env.DATABASE_PATH = join(tmp, 'runs.db');
process.env.RUN_MAX_STEPS = '10';
process.env.RUN_MAX_TOKENS = '1000000';

const { RunEngine } = await import('../../kernel/run-engine.js');
const { RunStore } = await import('../../store/run-store.js');
const { RunEventStore } = await import('../../store/run-event-store.js');
const { CheckpointStore } = await import('../../store/checkpoint-store.js');
const { FilesystemSkillRegistry } = await import('../../skill-runtime/filesystem-registry.js');
const { SkillExecutor } = await import('../../skill-runtime/skill-executor.js');
const { closeDb, taskStore } = await import('../../store/index.js');
const { registerRunRoutes } = await import('../run.routes.js');
const { registerTaskRoutes } = await import('../task.routes.js');
const { registerSystemRoutes } = await import('../system.routes.js');

const llm = {
  async chat() { return { content: '回答', toolCalls: [], usage: { inputTokens: 10, outputTokens: 5 }, stopReason: 'end' }; },
  async complete() { return { content: '（测试摘要器）无' }; },
};

const skillsDir = join(tmp, 'skills');
mkdirSync(skillsDir, { recursive: true });
const skillRegistry = new FilesystemSkillRegistry(skillsDir);
await skillRegistry.reloadAll();
const engine = new RunEngine({
  llm,
  skillRegistry,
  skillExecutor: new SkillExecutor(skillRegistry),
  runStore: new RunStore(),
  eventStore: new RunEventStore(),
  checkpointStore: new CheckpointStore(),
});
const app = Fastify();
const { GraphRunService } = await import('../../services/graph-run-service.js');
const graphs = new GraphRunService({
  skillExecutor: new SkillExecutor(skillRegistry), skillRegistry, runStore: engine.store,
  eventStore: engine.events, checkpointStore: new CheckpointStore(),
});
registerRunRoutes(app, engine, graphs);
registerTaskRoutes(app, {} as any, {} as any, engine);
registerSystemRoutes(app, skillRegistry);
await app.ready();

// 三个自动化会话、一个普通会话、一个没有会话的运行
const started = [
  engine.startRun({ goal: '评测题', sessionId: 'gaia-eval-session' }),
  engine.startRun({ goal: '另一批评测', sessionId: 'eval-batch-2' }),
  engine.startRun({ goal: '基准题', sessionId: 'benchmark-run' }),
  engine.startRun({ goal: '用户自己的对话', sessionId: 'sess_normal' }),
  engine.startRun({ goal: '没有会话的运行' }),
];
const store = (engine as any).store;
for (const s of started) {
  for (let i = 0; i < 200 && !['completed', 'failed', 'cancelled'].includes(store.get(s.runId)?.status); i++) {
    await new Promise(r => setTimeout(r, 20));
  }
}

const collect = async (url: string) => {
  const res = await app.inject({ method: 'GET', url });
  expect(res.statusCode).toBe(200);
  return res.json().items as any[];
};

afterAll(async () => {
  await Promise.all((engine as any).executions.values());
  await app.close();
  closeDb();
  rmSync(tmp, { recursive: true, force: true });
});

describe('启动任务 · 同一次发送可以重试', () => {
  const send = (key: string | undefined, payload: Record<string, unknown>) => app.inject({
    method: 'POST', url: '/api/runs', payload, headers: key ? { 'idempotency-key': key } : {},
  });
  const payload = { sessionId: 'retry', goal: '生成清单' };

  it('重复投递只创建一条记录；重新连接也能找回；换请求内容拒绝；删除后不残留', async () => {
    const key = 'send-again-a';
    const results = await Promise.all([send(key, payload), send(key, payload)]);
    try {
      const first = results.find(r => r.statusCode === 201)!;
      expect(first.json().sessionId).toBe('retry');
      const runId = first.json().runId;
      expect(results.map(r => r.statusCode).sort()).toEqual([200, 201]);
      expect(results.map(r => r.json().runId)).toEqual([runId, runId]);
      await Promise.all((engine as any).executions.values());
      expect(engine.store.list({ sessionId: 'retry' }).total).toBe(1);
      const reopened = Fastify();
      registerRunRoutes(reopened, engine);
      try {
        const replay = await reopened.inject({ method: 'POST', url: '/api/runs',
          headers: { 'idempotency-key': key }, payload: { goal: payload.goal, sessionId: 'retry' } });
        expect(replay.statusCode).toBe(200);
        expect(replay.json()).toMatchObject({ runId, status: 'completed', sessionId: 'retry' });
      } finally { await reopened.close(); }
      const conflict = await send(key, { ...payload, answerMode: 'quick' });
      expect(conflict.statusCode).toBe(409);
      expect(engine.store.list({ sessionId: 'retry' }).total).toBe(1);
      expect(engine.store.delete(runId)).toBe(true);
      const fresh = await send(key, payload);
      expect(fresh.statusCode).toBe(201);
      expect(fresh.json().runId).not.toBe(runId);
    } finally {
      await Promise.all((engine as any).executions.values());
      engine.store.deleteSession('retry');
    }
  });

  it('无编号的旧调用仍可连发，不同编号不合并，非法编号不启动，校验未通过不占号', async () => {
    try {
      expect((await send('bad request', payload)).statusCode).toBe(400);
      expect((await send('valid-1', { ...payload, workspaceId: 'missing' })).statusCode).toBe(400);
      expect(engine.store.list({ sessionId: 'retry' }).total).toBe(0);
      for (const key of [undefined, undefined, 'valid-1', 'valid-2']) {
        expect((await send(key, payload)).statusCode).toBe(201);
      }
      expect(engine.store.list({ sessionId: 'retry' }).total).toBe(4);
    } finally {
      await Promise.all((engine as any).executions.values());
      engine.store.deleteSession('retry');
    }
  });

  it('工作流也按发送编号去重，换成对话不能拿走同一编号', async () => {
    const body = { ...payload, mode: 'graph', graph: 'name: test\nnodes:\n  - { id: first, type: skill, skill: missing }\nedges: []' };
    try {
      const start = await send('graph-request', body);
      expect(start.statusCode).toBe(201);
      const retry = await send('graph-request', body);
      expect(retry.statusCode).toBe(200);
      expect(retry.json()).toMatchObject({ mode: 'graph', runId: start.json().runId });
      expect((await send('graph-request', payload)).statusCode).toBe(409);
      expect(engine.store.list({ sessionId: 'retry' }).total).toBe(1);
    } finally { engine.store.deleteSession('retry'); }
  });
});

describe('运行列表 · 自动化会话标记', () => {
  it('hasSession=true：评测 / 基准会话标 true，普通会话标 false，没有会话的运行不出现', async () => {
    const items = await collect('/api/runs?hasSession=true');
    const byGoal = new Map(items.map((x: any) => [x.goal, x]));
    expect([...byGoal.keys()].sort()).toEqual(['用户自己的对话', '另一批评测', '基准题', '评测题'].sort());
    expect(byGoal.get('评测题')?.automation_session).toBe(true);
    expect(byGoal.get('另一批评测')?.automation_session).toBe(true);
    expect(byGoal.get('基准题')?.automation_session).toBe(true);
    expect(byGoal.get('用户自己的对话')?.automation_session).toBe(false);
  });

  it('不带过滤时同样带标记（没有会话的运行不算自动化会话）', async () => {
    const items = await collect('/api/runs?limit=50');
    const byGoal = new Map(items.map((x: any) => [x.goal, x]));
    expect(byGoal.get('没有会话的运行')?.automation_session).toBe(false);
    expect(byGoal.get('用户自己的对话')?.automation_session).toBe(false);
    expect(byGoal.get('评测题')?.automation_session).toBe(true);
  });

  it('判定规则与"评测会话不写记忆"是同一条', () => {
    expect(engine.isAutomationSession('gaia-eval-session')).toBe(true);
    expect(engine.isAutomationSession('pawbench-abc')).toBe(true);
    expect(engine.isAutomationSession('sess_normal')).toBe(false);
    expect(engine.isAutomationSession(undefined)).toBe(false);
  });

  it('控制台与任务中心覆盖同一批对话、工作流和旧任务，保留原接口和筛选分页', async () => {
    expect(store.get(started[3].runId).status).toBe('completed');
    const date = '2020-01-01T00:00:00Z';
    taskStore.insert({ taskId: 'legacy', goal: '旧任务', userId: 'local', status: 'completed', createdAt: date, updatedAt: date });
    store.insert({ id: 'flow', goal: '工作流', mode: 'graph' });
    store.update('flow', { status: 'waiting_human' });
    store.insert({ id: 'paused', goal: '暂停的任务', sessionId: 'sess_normal', mode: 'free' });
    store.update('paused', { status: 'cancelled' });
    const url = '/api/tasks?includeRuns=true';
    expect((await collect('/api/tasks')).map(r => r.taskId)).toEqual(['legacy']);
    const { items, total } = (await app.inject(url)).json();
    expect(total).toBe(4);
    expect(items.map((r: any) => r.taskId)).toEqual(['paused', 'flow', started[3].runId, 'legacy']);
    expect(items[2]).toMatchObject({ mode: 'free', sessionId: 'sess_normal', status: 'completed' });
    expect(await collect(url + '&status=paused')).toEqual([items[0]]);
    expect(await collect(url + '&status=completed&offset=1&limit=1')).toEqual([items[3]]);
    const stats = (await app.inject('/api/stats?includeRuns=true')).json().tasks;
    expect(stats).toEqual({ total: 4, byStatus: { completed: 2, waiting_human: 1, paused: 1 }, successRate: 50 });
    expect((await app.inject('/api/stats')).json().tasks.total).toBe(1);
    store.delete('paused');
    store.delete('flow');
    taskStore.delete('legacy');
  });

  it('跟进只列在办和还可续办的末轮，续接、修订或计时停止不留下过期待办', async () => {
    const rows = [
      ['source', 'work', 'cancelled'], ['next', 'work', 'completed'],
      ['old', 'revised', 'cancelled'], ['branch', 'new', 'running'],
      ['hold', 'hold', 'cancelled'], ['ask', 'question', 'waiting_human'],
      ['incomplete', 'file', 'completed'], ['time', 'schedule', 'cancelled'], ['part', 'incomplete', 'completed'],
      ['hidden', 'eval-queue', 'running'], ['pausedAgain', 'work', 'cancelled'],
    ];
    for (const [id, sessionId, status] of rows) {
      store.insert({ id, goal: id, mode: 'free', sessionId, ...(id === 'branch' ? { parentRunId: 'old' } : {}) });
      store.update(id, { status, endReason: id === 'time' ? 'time_limit' : id === 'part' ? 'budget_exceeded' : id === 'incomplete' ? 'delivery_missing' : null });
    }
    try {
      const url = '/api/tasks?includeRuns=true';
      expect((await collect(url + '&status=paused')).map(r => r.taskId)).toContain('source');
      const all = await collect(url + '&follow=true');
      expect(all.map(r => r.taskId).sort()).toEqual(['ask', 'branch', 'hold', 'incomplete', 'part', 'pausedAgain']);
      expect(all.find(r => r.taskId === 'part').endReason).toBe('budget_exceeded');
      const page = (await app.inject(url + '&follow=true&limit=2&offset=2')).json();
      expect(page.total).toBe(6);
      expect(page.items).toEqual(all.slice(2, 4));
    } finally { for (const [id] of rows.reverse()) store.delete(id); }
  });

  it('跟进只显示主任务最新计划里的在做事项，已过期和子代理步骤不抢占', async () => {
    const id = 'progress';
    store.insert({ id, sessionId: 'progress', goal: '整理文件', mode: 'free' });
    store.update(id, { status: 'running' });
    try {
      const note = (seq: number, agentId: string, content: string, status = 'in_progress') => engine.events.insert({
        runId: id, seq, type: 'todo.updated', agentId, payload: { todos: [{ status, content }] },
      });
      note(1, 'main', '读取文件');
      note(2, 'main', '核对上次版本');
      note(3, 'other', '另一件事');
      const load = async () => (await collect('/api/tasks?includeRuns=true&follow=true')).find(r => r.taskId === id);
      expect((await load()).status).toBe('executing');
      expect((await load()).currentStep).toBe('核对上次版本');
      note(4, 'main', '核对上次版本', 'completed');
      expect((await load()).currentStep).toBeNull();
    } finally { store.delete(id); }
  });

  it('任务搜索在筛选和分页前按标题匹配，大小写无关，百分号和下划线按原文查找', async () => {
    const url = '/api/tasks?includeRuns=true';
    for (const [id, goal] of [['a', 'QA_100% 报告'], ['b', 'qa_100% 图表'], ['c', 'QA-1000 总表']]) {
      store.insert({ id, goal, mode: 'graph' });
      store.update(id, { status: id === 'b' ? 'failed' : 'completed' });
    }
    try {
      expect(await collect(url)).toHaveLength(4);
      const q = '&q=' + encodeURIComponent(' qa_100% ');
      const res = await app.inject(url + q + '&limit=1&offset=1');
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ total: 2, items: [{ taskId: 'a' }] });
      expect((await collect(url + q + '&status=failed')).map(t => t.taskId)).toEqual(['b']);
      expect(await collect(url + '&q=' + encodeURIComponent('评测'))).toEqual([]);
      expect(await collect(url + '&q=' + encodeURIComponent('自己的对话'))).toMatchObject([{ taskId: started[3].runId }]);
    } finally { for (const id of ['a', 'b', 'c']) store.delete(id); }
  });

  it('状态订阅只收到任务状态通知，完整订阅保留正文与事件信息', async () => {
    const { wsMessage } = await import('../../event/event-bus.js');
    const event = { type: 'loop.delta' as const, eventId: 'e', taskId: started[3].runId,
      payload: { delta: '仅完整订阅需要的正文' }, timestamp: '2020-01-01T00:00:00Z' };
    expect(store.get(event.taskId).status).toBe('completed');
    expect(JSON.parse(wsMessage(event, false)!)).toEqual(event);
    expect(wsMessage(event, true)).toBeNull();
    for (const type of ['run.completed', 'task.planning', 'tool.approval_required', 'question.answered'] as const) {
      expect(JSON.parse(wsMessage({ ...event, type }, true)!)).toEqual({ type });
    }
  });

  it('超过事件窗口的末尾产物仍能按会话和任务找到，附件与产物分开返回', async () => {
    const runId = 'long-files';
    const sessionId = 'long-thread';
    store.insert({ id: runId, goal: '读文件', mode: 'free', sessionId });
    try {
      const files = ['材料/季度 报表.csv'];
      engine.events.insert({ runId, seq: 1, type: 'run.created', payload: { files } });
      for (let i = 2; i <= 2000; i++) engine.events.insert({ runId, seq: i, type: 'loop.delta' });
      const file = { name: '结果.md', rel: 'output/结果.md' };
      engine.events.insert({ runId, seq: 2001, type: 'artifact', payload: file });
      engine.events.insert({ runId, seq: 2002, type: 'artifact', payload: file });
      expect(engine.events.countByRun(runId)).toBe(2002);
      expect(await collect('/api/runs/' + runId + '/artifacts')).toEqual([file]);
      const res = await app.inject('/api/sessions/' + sessionId + '/artifacts');
      expect(res.json()).toEqual({ byRun: { [runId]: [file] }, filesByRun: { [runId]: files } });
    } finally { store.delete(runId); }
  });

  it('回溯新要求只出现一次，旧上下文由存档继承，不作为提问的一部分', async () => {
    const source = started[3].runId;
    const previous = store.get(source).goal;
    const instruction = '仅列出决定，不改原文件';
    const attached = await collect('/api/runs/' + source + '/checkpoints');
    expect(attached.length).toBeGreaterThan(0);
    const fromSeq = attached.at(-1).seq;
    const response = await app.inject({ method: 'POST', url: '/api/runs/' + source + '/fork', payload: { fromSeq, instruction } });
    expect(response.statusCode).toBe(201);
    const { runId, sessionId } = response.json();
    try {
      await Promise.all((engine as any).executions.values());
      const fork = store.get(runId);
      expect(sessionId).not.toBe('sess_normal');
      expect(fork.parent_run_id).toBe(source);
      expect(fork.fork_from_seq).toBe(fromSeq);
      expect(fork.status).toBe('completed');
      const saved = (await collect('/api/runs/' + runId + '/checkpoints')).at(-1);
      const questions: string[] = saved.preview.filter((m: any) => m.role === 'user').map((m: any) => m.contentPreview);
      expect(questions).toContain(previous);
      expect(questions.filter(q => q.includes(instruction))).toEqual([instruction]);
      expect(fork.goal).toBe(instruction);
      expect(store.get(source).goal).toBe(previous);
    } finally { store.delete(runId); }
  });

  it('回溯响应带上提问与返回对话所需的标识，不能夹带完整回答', async () => {
    const id = started[3].runId;
    const response = (await app.inject('/api/runs/' + id + '/checkpoints')).json();
    expect(response.source).toEqual({ id, goal: store.get(id).goal, session_id: 'sess_normal', parent_run_id: null });
  });

  it('会话跨页时仍给出最初的标题和准确的轮数，并能拿到最早的附件和交付文件', async () => {
    const sessionId = 'history-page';
    const ids = Array.from({ length: 203 }, (_, i) => 'history-' + i);
    try {
      for (const [i, id] of ids.entries()) store.insert({ id, goal: i ? '后续' : '最初的标题', mode: 'free', sessionId });
      store.insert({ id: 'history-graph', goal: '不属于对话', mode: 'graph', sessionId });
      const first = ids[0];
      const file = { name: '初稿.md', rel: '资料/初稿.md' };
      engine.events.insert({ runId: first, seq: 1, type: 'run.created', payload: { files: ['记录.txt'] } });
      engine.events.insert({ runId: first, seq: 2, type: 'artifact', payload: file });
      engine.events.insert({ runId: first, seq: 3, type: 'artifact', payload: file });
      engine.events.insert({ runId: first, seq: 4, type: 'loop.delta', payload: { files: ['不要显示'] } });
      const page = (await app.inject('/api/runs?hasSession=true&mode=free&summary=true')).json();
      expect(page.items).toHaveLength(200);
      expect(page.items.some((r: any) => r.id === first)).toBe(false);
      expect(page.sessions?.[sessionId]).toEqual({ title: '最初的标题', count: 203 });
      const res = (await app.inject('/api/sessions/' + sessionId + '/artifacts')).json();
      expect(res.filesByRun).toEqual({ [first]: ['记录.txt'] });
      expect(res.byRun).toEqual({ [first]: [file] });
    } finally { for (const id of [...ids, 'history-graph']) store.delete(id); }
  });

  it('会话筛选先于分页，摘要不传答案，历史正文仍可单独拉取', async () => {
    const source = started[3].runId;
    const goal = store.get(source).goal;
    expect(store.get(source).final_content).toBe('回答');
    for (let i = 0; i < 205; i++) store.insert({ id: 'anon-' + i, goal: '单次任务', mode: 'free' });
    const url = '/api/runs?hasSession=true&mode=free&summary=true';
    const result = (await app.inject(url)).json();
    expect(result.total).toBe(4);
    const item = result.items.find((r: any) => r.id === source);
    expect(item).toMatchObject({ goal, session_id: 'sess_normal', automation_session: false });
    expect(item).not.toHaveProperty('final_content');
    expect(item).not.toHaveProperty('graph');
    expect(item).not.toHaveProperty('budget');
    expect(await collect(url + '&offset=1&limit=1')).toEqual([result.items[1]]);
    expect((await collect('/api/runs?sessionId=sess_normal')).find(r => r.id === source).final_content).toBe('回答');
  });
});
