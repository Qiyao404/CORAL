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
registerRunRoutes(app, engine);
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
