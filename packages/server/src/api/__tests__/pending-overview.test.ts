import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

/**
 * 控制台"等你拍板"的两个数据口（2026-12-25）：以前待审批有跨任务的列表接口，待回答的问题和触发器的失败记录没有——
 * 问题只能进到那条对话里才看得到，失败只能一个触发器一个触发器点开 execution 记录。
 *  · GET /api/questions/pending      跨任务列出还没答的问题（只看"等你处理"状态的任务）
 *  · GET /api/triggers/executions    所有触发器的执行记录合在一起，新的在前；可按结果筛
 */

const tmp = mkdtempSync(join(tmpdir(), 'coral-pending-'));
process.env.DATABASE_PATH = join(tmp, 'pending.db');

const Fastify = (await import('fastify')).default;
const { registerRunRoutes } = await import('../run.routes.js');
const { registerTriggerRoutes } = await import('../trigger.routes.js');
const { TriggerService } = await import('../../services/trigger-service.js');
const { closeDb } = await import('../../store/index.js');

const runs = [
  { id: 'r_wait', status: 'waiting_human', goal: '整理本周周报', session_id: 'sess_weekly' },
  { id: 'r_done', status: 'completed', goal: '已经做完的任务', session_id: null },
  { id: 'r_run', status: 'running', goal: '还在跑的任务', session_id: 'sess_other' },
];
const questions: Record<string, Array<{ questionId: string; question: string; options: string[]; allowMultiple: boolean }>> = {
  r_wait: [
    { questionId: 'q1', question: '周报发给谁？', options: ['全体', '只发组长'], allowMultiple: false },
    { questionId: 'q2', question: '要不要带上风险一节？', options: ['带', '不带'], allowMultiple: false },
  ],
  // 已经结束 / 还在跑的任务里即使残留着记录，也不该被列成"等你处理"（它们不在等人）
  r_done: [{ questionId: 'q_stale', question: '过期的', options: [], allowMultiple: false }],
};
const engine = {
  store: { list: () => ({ items: runs }) },
  listPendingQuestions: (runId: string) => questions[runId] ?? [],
} as any;

let app: ReturnType<typeof Fastify>;
const triggers = new TriggerService();
beforeAll(async () => {
  app = Fastify({ logger: false });
  registerRunRoutes(app as any, engine);
  registerTriggerRoutes(app as any, triggers);
  await app.ready();
});
afterAll(async () => {
  await app.close();
  closeDb();
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
});

describe('GET /api/questions/pending', () => {
  it('只列"等你处理"的任务里还没答的问题，带着任务目标与会话；其它状态的任务里的不列', async () => {
    const r = await app.inject({ method: 'GET', url: '/api/questions/pending' });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({
      items: [
        { runId: 'r_wait', goal: '整理本周周报', sessionId: 'sess_weekly', questionId: 'q1', question: '周报发给谁？', options: ['全体', '只发组长'], allowMultiple: false },
        { runId: 'r_wait', goal: '整理本周周报', sessionId: 'sess_weekly', questionId: 'q2', question: '要不要带上风险一节？', options: ['带', '不带'], allowMultiple: false },
      ],
    });
  });
});

describe('GET /api/triggers/executions', () => {
  const fire = (name: string, goal: string) => triggers.create({ name, kind: 'interval', spec: '3600', action: { mode: 'free', goal } }).schedule!;

  it('把所有触发器的执行记录合在一起，新的在前；每条带触发器的名字与启停状态', async () => {
    const a = fire('每日巡检', '巡检');
    const b = fire('每周汇总', '汇总');
    triggers.setEnabled(b.id, false); // 停用的那个这一拍不会被调度：把它重新启用后再拨到到期
    triggers.setEnabled(b.id, true);
    // 接线成一个必定失败的 startRun：两个触发器各记一条"失败"
    triggers.bind({ startRun: async () => { throw new Error('模拟：任务起不来'); } });
    const { getDb } = await import('../../store/db.js');
    const makeDue = (id: string) => getDb().prepare(`UPDATE schedules SET next_fire_at = ? WHERE id = ?`).run('2000-01-01T00:00:00.000Z', id);
    // 先让"每周汇总"发射，隔几毫秒再让"每日巡检"发射：触发器列表本身是"每周汇总"在前（新建的在前），
    // 所以"新的在前"必须靠按时间排才成立——不排序的话顺序正好是反的
    makeDue(b.id);
    expect(await triggers.tick()).toBe(0);
    await new Promise(r => setTimeout(r, 5));
    makeDue(a.id);
    expect(await triggers.tick()).toBe(0);

    const r = await app.inject({ method: 'GET', url: '/api/triggers/executions' });
    expect(r.statusCode).toBe(200);
    const items = r.json().items;
    expect(items).toHaveLength(2);
    expect(items.every((e: any) => e.status === 'failed' && e.detail.includes('任务起不来'))).toBe(true);
    expect(items.map((e: any) => e.triggerName)).toEqual(['每日巡检', '每周汇总']); // 后发射的在前
    expect(items[0].firedAt > items[1].firedAt).toBe(true);
    expect(Object.keys(items[0]).sort()).toEqual(['detail', 'durationMs', 'firedAt', 'id', 'runId', 'scheduleId', 'status', 'triggerEnabled', 'triggerName'].sort());
  });

  it('按结果筛（status=skipped 只留跳过的）；limit 管总数；不认识的状态值当没筛', async () => {
    const all = (await app.inject({ method: 'GET', url: '/api/triggers/executions?limit=1' })).json().items;
    expect(all).toHaveLength(1);
    const skipped = (await app.inject({ method: 'GET', url: '/api/triggers/executions?status=skipped' })).json().items;
    expect(skipped).toEqual([]); // 前提：目前只有失败记录，没有跳过的
    const failed = (await app.inject({ method: 'GET', url: '/api/triggers/executions?status=failed' })).json().items;
    expect(failed.length).toBeGreaterThan(0);
    expect(failed.every((e: any) => e.status === 'failed')).toBe(true);
    expect((await app.inject({ method: 'GET', url: '/api/triggers/executions?status=nonsense' })).json().items.length).toBe(failed.length);
  });
});
