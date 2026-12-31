import type { FastifyInstance } from 'fastify';
import { HOOK_SIGNATURE_HEADER, type TriggerService } from '../services/trigger-service.js';

/**
 * M3-5：触发器 API。
 *  · GET/POST   /api/triggers                  列表 / 创建（interval|cron|webhook；可带单轮时限 maxDurationMin；
 *                                              web 钩子可带验签密钥 secret 与回声窗口 echoWindowSec）
 *  · PATCH      /api/triggers/:id              启停 { enabled } / 改单轮时限 { maxDurationMin }（null = 不限）/
 *                                              改钩子护栏 { secret, echoWindowSec }
 *  · GET        /api/triggers/:id/executions   逐次执行记录（发射 / 跳过 / 失败 / 超时）
 *  · GET        /api/triggers/executions       所有触发器的执行记录合在一起（控制台"等你拍板"看失败）；?status= 可筛
 *  · DELETE     /api/triggers/:id              删除
 *  · POST       /api/hooks/:id                 webhook 入站（body 变量注入 goal 的 {{key}}）；设了密钥必须带
 *                                              x-coral-signature（不对 → 401）；上一轮没跑完 / 回声 → 409（这次没触发）
 */
export function registerTriggerRoutes(app: FastifyInstance, triggers: TriggerService): void {
  app.get('/api/triggers', async () => ({ items: triggers.list(),
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, offsetMinutes: new Date().getTimezoneOffset() }));

  app.post('/api/triggers', async (request, reply) => {
    const body = (request.body || {}) as {
      name?: string;
      kind?: 'interval' | 'cron' | 'webhook';
      spec?: string;
      action?: { mode?: 'free' | 'graph'; goal?: string; graph?: string; workspaceId?: string; sessionId?: string; freshSession?: boolean };
      maxDurationMin?: unknown;
      /** web 钩子的验签密钥（B13）：不填 = 不验签 */
      secret?: unknown;
      /** web 钩子的回声抑制窗口（秒，B13）：不填 = 不抑制；开了之后窗口内同样内容再来会被跳过 */
      echoWindowSec?: unknown;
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
        freshSession: body.action?.freshSession,
      },
      maxDurationMin: readMaxDuration(body.maxDurationMin),
      ...(body.secret === undefined ? {} : { secret: body.secret as string | null }),
      ...(body.echoWindowSec === undefined ? {} : { echoWindowSec: body.echoWindowSec as number | null }),
    });
    if (!r.ok) return reply.status(400).send({ error: r.message });
    // 没设密钥的 web 钩子：照旧能用，但把"谁知道地址谁能触发"说在前面
    const warning = body.kind === 'webhook' && !r.schedule!.hasSecret
      ? '这个钩子没设验签密钥：谁知道它的地址谁能触发。要只认自己发出的请求，修改时补一个 secret（8–128 字符）。'
      : undefined;
    return reply.status(201).send({ ...r, ...(warning ? { warning } : {}) });
  });

  app.patch('/api/triggers/:id', async (request, reply) => {
    const { id } = request.params as any;
    const body = (request.body || {}) as { name?: unknown; spec?: unknown; goal?: unknown; enabled?: unknown; maxDurationMin?: unknown; secret?: unknown; echoWindowSec?: unknown };
    if ('spec' in body || 'goal' in body || 'name' in body) {
      if (Object.keys(body).length !== 3 || typeof body.name !== 'string' || typeof body.goal !== 'string' ||
        typeof body.spec !== 'string' || !triggers.editRepeat(id, body.name, body.spec, body.goal)) {
        return reply.status(400).send({ error: '请核对独立计划的名称、周期和任务要求' });
      }
      return { success: true, schedule: triggers.get(id) };
    }
    const hasEnabled = 'enabled' in body;
    const hasLimit = 'maxDurationMin' in body;
    const hasSecret = 'secret' in body;
    const hasEcho = 'echoWindowSec' in body;
    if (!hasEnabled && !hasLimit && !hasSecret && !hasEcho) {
      return reply.status(400).send({ error: '需要 enabled、maxDurationMin、secret 或 echoWindowSec' });
    }
    if (hasEnabled && typeof body.enabled !== 'boolean') return reply.status(400).send({ error: 'enabled 必须是布尔值' });
    if (hasEnabled) {
      const r = await triggers.setEnabled(id, body.enabled as boolean); // 审查 P1：漏 await 恒 404
      if (!r.ok) return reply.status(404).send({ error: r.message });
    }
    if (hasLimit) {
      const r = triggers.setMaxDuration(id, readMaxDuration(body.maxDurationMin));
      if (!r.ok) return reply.status(r.message === '触发器不存在' ? 404 : 400).send({ error: r.message });
    }
    if (hasSecret || hasEcho) {
      const r = triggers.setWebhookGuard(id, {
        ...(hasSecret ? { secret: (body.secret ?? null) as string | null } : {}),
        ...(hasEcho ? { echoWindowSec: readEchoWindow(body.echoWindowSec) } : {}),
      });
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

  // 验签要对"原始正文字节"算 HMAC（B13）：在解析之前把字节留一份（只对入站钩子）
  app.addHook('preParsing', async (request, _reply, payload) => {
    if (request.method !== 'POST' || !request.url.split('?')[0].startsWith('/api/hooks/')) return payload;
    const { Transform } = await import('node:stream');
    const chunks: Buffer[] = [];
    const tap = new Transform({
      transform(chunk: Buffer, _enc, cb) { chunks.push(Buffer.from(chunk)); cb(null, chunk); },
      flush(cb) { (request as unknown as { rawBody?: Buffer }).rawBody = Buffer.concat(chunks); cb(); },
    });
    return payload.pipe(tap);
  });

  // 入站 webhook：POST /api/hooks/:id（body 的顶层键可注入 goal 的 {{key}}）。
  // 设了密钥的钩子必须带 x-coral-signature（HMAC-SHA256）；回声 / 重叠 → 409 + 专门的码（这次没触发，稍后再试）
  app.post('/api/hooks/:id', async (request, reply) => {
    const { id } = request.params as any;
    const body = (request.body || {}) as Record<string, any>;
    const headers = request.headers as Record<string, string | string[] | undefined>;
    const signature = headers[HOOK_SIGNATURE_HEADER];
    const r = await triggers.fireWebhook(id, body, {
      rawBody: (request as unknown as { rawBody?: Buffer }).rawBody,
      signature: Array.isArray(signature) ? signature[0] : signature,
    }); // body 本体注入变量（服务内部再包 {body}）
    if (!r.ok) {
      if (r.code === 'HOOK_SIGNATURE_INVALID') return reply.status(401).send({ error: r.message, code: r.code });
      // 上一轮还在跑 / 回声：这次没触发，但 webhook 本身没问题 → 409（调用方稍后再试）
      const retryLater = r.code === 'TRIGGER_OVERLAP_SKIPPED' || r.code === 'TRIGGER_ECHO_SUPPRESSED';
      return reply.status(id.startsWith('hook_') ? (retryLater ? 409 : 400) : 404).send({ error: r.message, ...(r.code ? { code: r.code } : {}) });
    }
    return { success: true, runId: r.runId };
  });
}

/** 回声窗口入参：只认数字或 null；别的类型一律判为不合法（交给服务层统一报错） */
function readEchoWindow(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return null;
  return typeof value === 'number' ? value : Number.NaN;
}

/** 单轮时限入参：只认数字或 null / 省略；别的类型一律判为不合法（交给服务层统一报错） */
function readMaxDuration(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return null;
  return typeof value === 'number' ? value : Number.NaN;
}
