import type { FastifyInstance } from 'fastify';
import type { TriggerService } from '../services/trigger-service.js';

/**
 * M3-5：触发器 API。
 *  · GET/POST   /api/triggers                  列表 / 创建（interval|cron|webhook；可带单轮时限 maxDurationMin）
 *  · PATCH      /api/triggers/:id              启停 { enabled } / 改单轮时限 { maxDurationMin }（null = 不限）
 *  · GET        /api/triggers/:id/executions   逐次执行记录（发射 / 跳过 / 失败 / 超时）
 *  · GET        /api/triggers/executions       所有触发器的执行记录合在一起（控制台"等你拍板"看失败）；?status= 可筛
 *  · DELETE     /api/triggers/:id              删除
 *  · POST       /api/hooks/:id                 webhook 入站（body 变量注入 goal 的 {{key}}）；
 *                                              上一轮还没跑完时回 409（防重叠）
 */
export function registerTriggerRoutes(app: FastifyInstance, triggers: TriggerService): void {
  app.get('/api/triggers', async () => ({ items: triggers.list() }));

  app.post('/api/triggers', async (request, reply) => {
    const body = (request.body || {}) as {
      name?: string;
      kind?: 'interval' | 'cron' | 'webhook';
      spec?: string;
      action?: { mode?: 'free' | 'graph'; goal?: string; graph?: string; workspaceId?: string; sessionId?: string };
      maxDurationMin?: unknown;
    };
    if (typeof body.name !== 'string' || !['interval', 'cron', 'webhook'].includes(body.kind ?? '')) {
      return reply.status(400).send({ error: '需要 name 和 kind（interval/cron/webhook）' });
    }
    const r = triggers.create({
      name: body.name,
      kind: body.kind!,
      spec: body.spec ?? '',
      action: {
        mode: body.action?.mode ?? 'free',
        goal: body.action?.goal ?? '',
        graph: body.action?.graph,
        workspaceId: body.action?.workspaceId,
        // 续写既有会话（持久 inbox）：fire 不开新对话，投递到该会话续接上下文
        sessionId: body.action?.sessionId,
      },
      maxDurationMin: readMaxDuration(body.maxDurationMin),
    });
    if (!r.ok) return reply.status(400).send({ error: r.message });
    return reply.status(201).send(r);
  });

  app.patch('/api/triggers/:id', async (request, reply) => {
    const { id } = request.params as any;
    const body = (request.body || {}) as { enabled?: unknown; maxDurationMin?: unknown };
    const hasEnabled = 'enabled' in body;
    const hasLimit = 'maxDurationMin' in body;
    if (!hasEnabled && !hasLimit) return reply.status(400).send({ error: '需要 enabled 或 maxDurationMin' });
    if (hasEnabled && typeof body.enabled !== 'boolean') return reply.status(400).send({ error: 'enabled 必须是布尔值' });
    if (hasEnabled) {
      const r = await triggers.setEnabled(id, body.enabled as boolean); // 审查 P1：漏 await 恒 404
      if (!r.ok) return reply.status(404).send({ error: r.message });
    }
    if (hasLimit) {
      const r = triggers.setMaxDuration(id, readMaxDuration(body.maxDurationMin));
      if (!r.ok) return reply.status(r.message === '触发器不存在' ? 404 : 400).send({ error: r.message });
    }
    return { success: true, schedule: triggers.get(id) };
  });

  // 逐次执行记录：时间 / 对应的 run / 结果（发射、跳过、失败、超时）/ 说明
  app.get('/api/triggers/:id/executions', async (request, reply) => {
    const { id } = request.params as any;
    if (!triggers.get(id)) return reply.status(404).send({ error: '触发器不存在' });
    const limit = Number((request.query as any)?.limit);
    return { items: triggers.listExecutions(id, Number.isFinite(limit) && limit > 0 ? limit : undefined) };
  });

  // 所有触发器的执行记录合在一起（控制台"等你拍板"看失败用，2026-12-25）：新的在前；
  // status 可筛（started / skipped / failed / timed_out，不认识的值当没筛）；limit 管合并后的总数
  app.get('/api/triggers/executions', async (request) => {
    const q = (request.query ?? {}) as { limit?: string; status?: string };
    const limit = Math.trunc(Number(q.limit));
    const wanted = ['started', 'skipped', 'failed', 'timed_out'].includes(q.status ?? '') ? q.status : undefined;
    const items: Array<Record<string, any>> = [];
    for (const s of triggers.list()) {
      for (const e of triggers.listExecutions(s.id, limit)) {
        if (wanted && e.status !== wanted) continue;
        items.push({ ...e, triggerName: s.name, triggerEnabled: s.enabled === 1 });
      }
    }
    items.sort((a, b) => b.firedAt.localeCompare(a.firedAt) || b.id.localeCompare(a.id));
    return { items: limit > 0 ? items.slice(0, limit) : items };
  });

  app.delete('/api/triggers/:id', async (request, reply) => {
    const { id } = request.params as any;
    const r = triggers.remove(id);
    if (!r.ok) return reply.status(404).send({ error: r.message });
    return r;
  });

  // 入站 webhook：POST /api/hooks/:id（body 的顶层键可注入 goal 的 {{key}}）
  app.post('/api/hooks/:id', async (request, reply) => {
    const { id } = request.params as any;
    const body = (request.body || {}) as Record<string, any>;
    const r = await triggers.fireWebhook(id, body); // 第二参就是 body 本体（服务内部再包 {body} 注入变量）
    if (!r.ok) {
      // 上一轮还在跑：这次没触发，但 webhook 本身没问题 → 409（调用方稍后再试）
      const overlap = r.message.includes('还在运行');
      return reply.status(id.startsWith('hook_') ? (overlap ? 409 : 400) : 404).send({ error: r.message, ...(overlap ? { code: 'TRIGGER_OVERLAP_SKIPPED' } : {}) });
    }
    return { success: true, runId: r.runId };
  });
}

/** 单轮时限入参：只认数字或 null / 省略；别的类型一律判为不合法（交给服务层统一报错） */
function readMaxDuration(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return null;
  return typeof value === 'number' ? value : Number.NaN;
}
