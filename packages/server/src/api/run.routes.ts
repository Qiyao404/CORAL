import { attachmentDisposition } from './download.js';
import { MAX_PREVIEW_TEXT } from './workspace-file.routes.js';
import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { RunEngine } from '../kernel/run-engine.js';
import type { GraphRunService } from '../services/graph-run-service.js';
import { parseAndValidateGraphYaml } from '../kernel/graph/dsl.js';

/**
 * M1-5：Free 模式 run API；M2：Graph 模式接入。
 *  · POST /api/runs                    创建并异步执行（mode=free：goal + sessionId + 预算覆盖；
 *                                      mode=graph：goal + graph（YAML 文本）+ input 运行时输入）
 *  · GET  /api/runs                    列表（session/status/mode 过滤 + 分页）
 *  · GET  /api/runs/:id                详情（run + 全量事件 + checkpoint 元数据）
 *  · GET  /api/runs/:id/events         事件增量分页（afterSeq 游标，M1-9）
 *  · POST /api/runs/:id/cancel         取消（立即中止 loop/工具/LLM/图节点）
 *  · POST /api/runs/:id/input          运行中补充；mode=interrupt 打断当前这一步（任务不结束）
 *  · POST /api/runs/:id/switch-model   中途换模型（下一个步边界起生效）
 *  · GET  /api/runs/:id/stream         SSE 实时流（taskId=runId 路由 + 心跳）
 *  · POST /api/runs/:id/resume         M2-5：中断的 graph run 从 checkpoint 续跑
 *  · GET  /api/runs/graph/resumable    M2-5：可恢复列表（重启提示）
 *  · POST /api/graphs/validate         M2-2：YAML 校验（Workflow 编辑器用）
 *  · GET  /api/approvals/pending       M2-4：审批中心 — 跨 run 待审批列表
 */
export function registerRunRoutes(app: FastifyInstance, engine: RunEngine, graphSvc?: GraphRunService): void {
  app.post('/api/runs', async (request, reply) => {
    const body = (request.body || {}) as {
      goal?: string;
      sessionId?: string;
      budget?: { maxSteps?: number; maxTokens?: number; maxCostUsd?: number };
      workspaceId?: string;
      extraSystem?: string;
      files?: string[];
      continueSession?: boolean;
      followUp?: { runId: string; action: 'continue' | 'revise' };
      mode?: 'free' | 'graph';
      /** 模型路由：指定本 run 使用的 LLM 配置档案 ID（llm_profiles 表） */
      modelProfileId?: string;
      /** 回答模式：'quick' = 少调工具、直接给简明答案（缺省 = 详细，现有标准） */
      answerMode?: 'quick' | 'detailed';
      /** mode=graph：graph DSL 的 YAML 文本（前端编辑器直传） */
      graph?: string;
      /** mode=graph：运行时输入（覆盖 graph.input 默认值） */
      input?: Record<string, any>;
      // workspaceId 两模式共用：free = 文件工具域；graph = 技能产物落点（CORAL_OUTPUT_DIR）
    };

    if (typeof body.goal !== 'string' || body.goal.trim().length === 0) {
      return reply.status(400).send({ error: '缺少 goal 参数' });
    }

    const key = request.headers['idempotency-key'];
    if (key !== undefined && (typeof key !== 'string' || !/^[a-zA-Z0-9._:-]{1,128}$/.test(key))) {
      return reply.status(400).send({ error: '无效的 Idempotency-Key' });
    }
    // 对象属性顺序不影响重试。数组（文件、工作流输入等）的顺序仍有意义。
    const receipt = key ? {
      key,
      hash: createHash('sha256').update(JSON.stringify(body, (_, v) =>
        v && typeof v === 'object' && !Array.isArray(v)
          ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v)).digest('hex'),
    } : undefined;
    const replay = () => {
      if (!receipt) return;
      const old = engine.store.findRequest(receipt.key);
      if (!old) return;
      if (old.hash !== receipt.hash) return reply.status(409).send({ error: '该发送编号已用于另一项任务' });
      return reply.status(200).send({
        runId: old.runId, sessionId: old.sessionId ?? undefined, status: old.status,
        ...(old.mode === 'graph' ? { mode: old.mode } : {}),
      });
    };
    // 在校验续接来源前查找，原任务的状态可能已经改变。跨进程争用同一编号时，在捕获处再查一次。
    const existing = replay();
    if (existing) return existing;

    // M2：Graph 模式分支
    if (body.mode === 'graph') {
      if (!graphSvc) return reply.status(501).send({ error: 'graph 模式未启用' });
      if (typeof body.graph !== 'string' || !body.graph.trim()) {
        return reply.status(400).send({ error: 'graph 模式需要 graph 参数（YAML 文本）' });
      }
      const parsed = parseAndValidateGraphYaml(body.graph);
      if (!parsed.ok) {
        return reply.status(400).send({ error: 'graph 校验失败', issues: parsed.issues });
      }
      try {
        const { runId, sessionId } = graphSvc.startGraphRun({
          goal: body.goal,
          graph: parsed.graph!,
          input: body.input,
          sessionId: body.sessionId,
          workspaceId: body.workspaceId,
        }, receipt);
        return reply.status(201).send({ runId, sessionId, status: 'running', mode: 'graph' });
      } catch (err: any) {
        return replay() ?? reply.status(400).send({ error: err?.message ?? '创建 graph run 失败' });
      }
    }

    try {
      const { runId, sessionId } = engine.startRun({
        goal: body.goal,
        sessionId: body.sessionId,
        budget: body.budget,
        workspaceId: body.workspaceId,
        extraSystem: body.extraSystem,
        files: body.files,
        continueSession: body.continueSession,
        followUp: body.followUp,
        modelProfileId: body.modelProfileId,
        answerMode: body.answerMode,
      }, receipt);
      return reply.status(201).send({ runId, sessionId, status: 'running' });
    } catch (err: any) {
      return replay() ?? reply.status(400).send({ error: err?.message ?? '创建 run 失败' });
    }
  });

  app.get('/api/runs', async (request) => {
    const { sessionId, status, mode, limit, offset, hasSession, summary } = request.query as any;
    // hasSession=true：只返回有 session_id 的 run（评测等一次性 run 排除——
    // 不加此过滤时 100 条评测 run 会把用户对话挤出前端 limit 窗口）
    const base = engine.store.list({
      sessionId: sessionId || undefined,
      status: status || undefined,
      mode: mode || undefined,
      hasSession: hasSession === 'true',
      summary: summary === 'true',
      limit: Math.max(1, Math.min(parseInt(limit) || (hasSession === 'true' ? 200 : 50), 200)),
      offset: Math.max(0, parseInt(offset) || 0),
    });
    // 每个运行带上"是否属于自动化会话"：对话页打开时不自动选中这类会话
    const items = (base.items ?? []).map((r: any) => ({
      ...r,
      ...(summary !== 'true' && r.mode === 'free' && r.status === 'cancelled' && !r.final_content && sessionId
        ? { final_content: engine.events.progress(r.id).join('\n\n') } : {}),
      automation_session: engine.isAutomationSession(r.session_id),
    }));
    if (hasSession !== 'true') return { ...base, items };
    const sessions = summary === 'true' && mode === 'free' && base.total > items.length
      ? engine.store.sessionSummaries([...new Set<string>(items.map(r => r.session_id))]) : undefined;
    return { ...base, supportsFollowUp: true, items, sessions };
  });

  app.get('/api/runs/:runId', async (request, reply) => {
    const { runId } = request.params as any;
    const detail = engine.getRunDetail(runId);
    if (!detail) return reply.status(404).send({ error: 'run 不存在' });
    return detail;
  });

  app.get('/api/runs/:runId/events', async (request, reply) => {
    const { runId } = request.params as any;
    const { afterSeq, limit } = request.query as any;
    const run = engine.store.get(runId);
    if (!run) return reply.status(404).send({ error: 'run 不存在' });

    const after = parseInt(afterSeq) || 0;
    const items = engine.events.listByRun(runId, after, Math.min(parseInt(limit) || 50, 500));
    return {
      runId,
      afterSeq: after,
      // 供客户端续拉游标：最后一条的 seq（无新事件时维持原值）
      nextAfterSeq: items.length > 0 ? items[items.length - 1].seq : after,
      total: engine.events.countByRun(runId),
      items,
    };
  });

  // 一错一规（人工采纳）：把一条检查行追加进该 run 工作区的 CHECKS.md（同类任务永久生效）
  app.post('/api/runs/:runId/checks/promote', async (request, reply) => {
    const { runId } = request.params as any;
    const body = (request.body || {}) as { line?: string };
    const r = engine.promoteCheck(runId, String(body.line ?? ''));
    if (!r.ok) return reply.status(400).send({ error: r.message });
    return r;
  });

  // 反问（ask_user）：待答问题列表（前端刷新恢复）+ 作答（choice 下标数组 / free 自由文本）
  app.get('/api/runs/:runId/questions', async (request) => {
    const { runId } = request.params as any;
    return { items: engine.listPendingQuestions(runId) };
  });

  app.post('/api/runs/:runId/questions/:questionId/answer', async (request, reply) => {
    const { runId, questionId } = request.params as any;
    const body = (request.body || {}) as { choice?: number[]; free?: string };
    const r = engine.answerQuestion(runId, questionId, body);
    if (!r.ok) return reply.status(400).send({ error: r.message });
    return r;
  });

  // 运行中用户补充：默认（mode=inject）进入该 run 的注入邮箱，下一步边界送达模型
  //（终态 run 返回 409 — 前端引导走"排队→续接下一轮"）；
  // mode=interrupt（B8）：收下补充并打断当前这一步——在途的模型 / 工具调用作废，任务不结束，补充进下一次请求
  app.post('/api/runs/:runId/input', async (request, reply) => {
    const { runId } = request.params as any;
    const body = (request.body || {}) as { content?: string; report?: boolean; mode?: string };
    if (body.mode !== undefined && body.mode !== 'inject' && body.mode !== 'interrupt') {
      return reply.status(400).send({ error: 'mode 只能是 inject（默认：等这一步做完再送达）或 interrupt（打断当前这一步）' });
    }
    const r = body.report === true ? engine.requestReport(runId) : engine.injectUserInput(runId, String(body.content ?? ''));
    if (!r.ok) return reply.status(409).send({ error: r.message });
    if (body.mode === 'interrupt') {
      const verdict = engine.interruptStep(runId);
      if (!verdict.ok) return reply.status(409).send({ error: verdict.message });
      return { ...r, interrupted: true, message: verdict.message };
    }
    return r;
  });

  // 中途换模型（B9）：下一个步边界起，主循环改用指定配置的模型
  app.post('/api/runs/:runId/switch-model', async (request, reply) => {
    const { runId } = request.params as any;
    const body = (request.body || {}) as { modelProfileId?: string };
    const r = await engine.switchModel(runId, String(body.modelProfileId ?? ''));
    if (!r.ok) return reply.status(409).send({ error: r.message });
    return { ok: true, model: r.model, message: r.message };
  });

  app.post('/api/runs/:runId/cancel', async (request, reply) => {
    const { runId } = request.params as any;
    const run = engine.store.get(runId);
    const result = run?.mode === 'graph' && graphSvc
      ? graphSvc.cancelGraphRun(runId)
      : engine.cancelRun(runId);
    if (!result.ok) return reply.status(404).send({ error: result.message });
    return { success: true, message: result.message };
  });

  // ── M4-1：Time-Travel（checkpoint 时间轴 + fork）────────────

  // checkpoint 详情（含消息状态 — 时间轴预览用）
  app.get('/api/runs/:runId/checkpoints', async (request, reply) => {
    const { runId } = request.params as any;
    const run = engine.store.get(runId);
    if (!run) return reply.status(404).send({ error: 'run 不存在' });
    const metas = engine.checkpoints.listByRun(runId);
    const items = metas.map(m => {
      const state = engine.checkpoints.get(runId, m.seq);
      const messages = (state?.messages ?? []) as Array<any>;
      return {
        seq: m.seq,
        kind: m.kind,
        label: m.label,
        createdAt: m.createdAt,
        messageCount: messages.length,
        // 精确重放字段：该步模型看到的系统提示预览 + 模型配置 + 上下文操作数
        systemPreview: state?.system ? state.system.slice(0, 400) : null,
        model: state?.model ?? null,
        contextOpsCount: state?.contextOps?.length ?? 0,
        // 预览：每条消息的角色 + 摘要（不含工具结果全文 — 防大 payload）
        preview: messages.map(msg => ({
          role: msg.role,
          toolName: msg.toolName ?? null,
          contentPreview: typeof msg.content === 'string' ? msg.content.slice(0, 160) : '',
          toolCalls: msg.toolCalls?.map((c: any) => c.name) ?? undefined,
        })),
      };
    });
    const { id, goal, session_id, parent_run_id } = run;
    return { runId, items, source: { id, goal, session_id, parent_run_id: parent_run_id ?? null } };
  });

  // fork：从任意 checkpoint 回放为新 run（可选追加新指令）
  app.post('/api/runs/:runId/fork', async (request, reply) => {
    const { runId } = request.params as any;
    const body = (request.body || {}) as { fromSeq?: number; instruction?: string };
    const run = engine.store.get(runId);
    if (!run) return reply.status(404).send({ error: 'run 不存在' });
    if (run.mode !== 'free') return reply.status(400).send({ error: 'Time-Travel fork 仅支持 free 模式 run（graph 用 resume）' });

    const fromSeq = Number(body.fromSeq);
    if (!Number.isInteger(fromSeq) || fromSeq < 0) return reply.status(400).send({ error: '需要 fromSeq（checkpoint 序号；0 = 从任务起点重放）' });
    // fromSeq=0：任务起点重放（无中间历史）— 模式A 改答的边界情形：
    // 模型第一步就 ask_user 时，"提问前"就是起点（checkpoint 编号从 1 起）。
    // 必须种入原始目标 — 否则 fork 拿不到任务本身（实测：模型只能自由发挥）
    const state: { messages?: Array<{ role: string; content: string }>; system?: string } | null = fromSeq === 0
      ? { messages: [{ role: 'user', content: run.goal }] }
      : engine.checkpoints.get(runId, fromSeq);
    if (!state || (fromSeq > 0 && !state.messages?.length)) return reply.status(404).send({ error: `checkpoint ${fromSeq} 不存在或无消息` });

    // 主循环会把 goal 作为新消息追加一次。种子里仅保留存档时的原始消息。
    const instruction = String(body.instruction ?? '').trim();

    // 工作区双源：run.workspace_id（终审 P2 入库）优先，事件 payload 兜底
    const created = engine.events.listByRun(runId, 0, 50).find(e => e.type === 'run.created');
    const workspaceId = (run as any).workspace_id ?? (created?.payload as any)?.workspace?.id as string | undefined;

    try {
      // 用户实测语义：fork 生成【新对话 B】（继承截至 fork 点的全部上下文），
      // 源对话 A 保持不变 — B 经 parent_run_id 血缘与 A 归入同一对话集
      const newSessionId = `sess_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
      const result = engine.startRun({
        goal: instruction || '继续之前的任务',
        sessionId: newSessionId,
        workspaceId,
        parentRunId: runId,
        forkFromSeq: fromSeq,
        initialHistory: state.messages as any,
        // 精确重放：源 checkpoint 记录了当时的系统提示 → fork 一字不差复现
        ...(state.system ? { forkSystem: state.system } : {}),
      });
      return reply.status(201).send({ ...result, forkFrom: runId, fromSeq });
    } catch (err: any) {
      return reply.status(400).send({ error: err?.message ?? 'fork 失败' }); // 终审 P2：工作区被删/超限 → 400
    }
  });

  // ── 上下文用量（用量指示器）────────────────────
  app.get('/api/sessions/:sessionId/context-usage', async (request, reply) => {
    const { sessionId } = request.params as any;
    const { items } = engine.store.list({ sessionId, limit: 50 });
    if (items.length === 0) return { sessionId, contextChars: 0, contextMax: 1_000_000, messageCount: 0, sessionContext: null };

    // 取最近一个有 checkpoint 的 run 的最新快照
    let contextChars = 0;
    let messageCount = 0;
    for (const run of items) {
      const cps = engine.checkpoints.listByRun(run.id);
      if (cps.length === 0) continue;
      const state = engine.checkpoints.get(run.id, cps[cps.length - 1].seq);
      if (state?.messages?.length) {
        contextChars = state.messages.reduce((n: number, m: any) => n + (m.content ?? '').length, 0);
        messageCount = state.messages.length;
        break;
      }
    }

    // 会话上下文（文件摘要等）
    let sessionContext: { fileCount: number; keyPointCount: number; totalChars: number } | null = null;
    try {
      const { SessionContextService } = await import('../services/session-context-service.js');
      const { platformConfig } = await import('../services/config.js');
      const svc = new SessionContextService(
        (await import('path')).dirname(platformConfig.databasePath)
      );
      const ctx = svc.get(sessionId);
      const total = svc.toPromptText(sessionId).length;
      if (ctx.fileSummaries.length > 0 || ctx.keyPoints.length > 0) {
        sessionContext = {
          fileCount: ctx.fileSummaries.length,
          keyPointCount: ctx.keyPoints.length,
          totalChars: total,
        };
      }
    } catch { /* ignore */ }

    return { sessionId, contextChars, contextMax: 1_000_000, messageCount, sessionContext };
  });

  // ── M2：Graph 模式端点 ──────────────────────────────────

  // M2-5：可恢复列表（服务重启后的提示）
  app.get('/api/runs/graph/resumable', async () => {
    if (!graphSvc) return { items: [] };
    return { items: graphSvc.listResumable() };
  });

  // M2-5：从最近 checkpoint 续跑
  app.post('/api/runs/:runId/resume', async (request, reply) => {
    const { runId } = request.params as any;
    if (!graphSvc) return reply.status(501).send({ error: 'graph 模式未启用' });
    const result = graphSvc.resumeGraphRun(runId);
    if (!result.ok) return reply.status(400).send({ error: result.message });
    return { success: true, message: result.message };
  });

  // M2-2：YAML 校验（Workflow 编辑器的「校验」按钮）
  app.post('/api/graphs/validate', async (request, reply) => {
    const body = (request.body || {}) as { graph?: string };
    if (typeof body.graph !== 'string') {
      return reply.status(400).send({ error: '缺少 graph 参数（YAML 文本）' });
    }
    const parsed = parseAndValidateGraphYaml(body.graph);
    return {
      ok: parsed.ok,
      issues: parsed.issues,
      ...(parsed.ok ? { topoOrder: parsed.topoOrder, graph: parsed.graph } : {}),
    };
  });

  // M2-3：goal→graph AI 编译（x-planning 提示随技能清单注入；校验失败自愈重试一次）
  app.post('/api/graphs/compile', async (request, reply) => {
    const body = (request.body || {}) as { goal?: string };
    if (!graphSvc) return reply.status(501).send({ error: 'graph 模式未启用' });
    if (typeof body.goal !== 'string' || !body.goal.trim()) {
      return reply.status(400).send({ error: '缺少 goal 参数' });
    }
    const { llmClient } = await import('../services/llm-client.js');
    const { FilesystemSkillRegistry } = await import('../skill-runtime/filesystem-registry.js');
    const { platformConfig } = await import('../services/config.js');
    const { compileGoalToGraph } = await import('../kernel/graph/graph-compiler.js');
    const registry = new FilesystemSkillRegistry(platformConfig.skillsDir);
    await registry.reloadAll();
    const hints = registry.listAll().map((m: any) => ({
      name: m.name,
      description: m.description,
      inputSchema: m.inputSchema,
      outputSchema: m.outputSchema,
      ...(m.xPlanning ? { xPlanning: m.xPlanning } : {}),
    }));
    const result = await compileGoalToGraph(body.goal, hints, llmClient as any);
    if (!result.ok) return reply.status(422).send({ error: result.error, issues: result.issues });
    return { graph: result.graph, yaml: result.yaml, attempts: result.attempts };
  });

  // M2-4：审批中心 — 跨 run 待审批（free 工具审批 + graph 节点审批合并）
  function* waitingRuns() {
    let offset = 0;
    while (true) {
      const page = engine.store.list({ status: 'waiting_human', summary: true, limit: 200, offset });
      for (const run of page.items) if (run.status === 'waiting_human') yield run;
      offset += page.items.length;
      if (!page.items.length || !(offset < page.total)) break;
    }
  }

  app.get('/api/approvals/pending', async (request) => {
    const details = (request.query as { details?: string }).details === 'true';
    const items: Array<Record<string, any>> = [];
    for (const r of waitingRuns()) {
      for (const p of engine.listPendingApprovals(r.id, details)) {
        items.push({ runId: r.id, goal: r.goal, sessionId: r.session_id, kind: 'tool', ...p });
      }
    }
    if (graphSvc) {
      for (const p of graphSvc.listAllPendingApprovals()) {
        items.push({ kind: 'node', ...p });
      }
    }
    return { items };
  });

  // 跨 run 的待回答问题（控制台"等你拍板"用，2026-12-25）：和 /api/approvals/pending 同一个扫法——
  // 只看"等你处理"状态的任务里还没答的问题，带着任务目标与会话，界面上能直接点回去作答
  app.get('/api/questions/pending', async () => {
    const items: Array<Record<string, any>> = [];
    for (const r of waitingRuns()) {
      for (const q of engine.listPendingQuestions(r.id)) {
        items.push({ runId: r.id, goal: r.goal, sessionId: r.session_id ?? null, ...q });
      }
    }
    return { items };
  });

  // M1 复审补（用户反馈）：删除对话 — 单个 run / 整个会话
  app.delete('/api/runs/:runId', async (request, reply) => {
    const { runId } = request.params as any;
    const result = engine.deleteRun(runId);
    if (!result.ok) return reply.status(404).send({ error: result.message });
    return { success: true, message: result.message };
  });

  app.delete('/api/sessions/:sessionId', async (request, reply) => {
    const { sessionId } = request.params as any;
    const deleted = engine.deleteSession(sessionId);
    if (deleted === 0) return reply.status(404).send({ error: '会话不存在' });
    return { success: true, deleted };
  });

  // M1-10：审批流 — 解决一个待审批（diff 卡片的 通过/拒绝；
  // scope='session' = 本对话内同工作区同工具总是允许；
  // reason = 拒绝时留的说明，原样交给运行引擎，由它回给模型——"拒绝并说明"）
  app.post('/api/runs/:runId/approvals/:approvalId', async (request, reply) => {
    const { runId, approvalId } = request.params as any;
    const body = (request.body || {}) as { approved?: boolean; input?: Record<string, any>; scope?: 'once' | 'session'; reason?: unknown };
    const run = engine.store.get(runId);
    if (typeof body.approved !== 'boolean') return reply.status(400).send({ error: 'approved 必须是布尔值' });
    // 说明：只认文字；去首尾空白；留空当作没写（文案与原来一样）；太长截到 500 字——用户要的是"拒绝"这个动作先成立
    const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim().slice(0, 500) : undefined;
    // M2-4：graph 节点审批支持改参数后继续（input 覆盖节点输入）
    const ok = run?.mode === 'graph' && graphSvc
      ? graphSvc.resolveApproval(runId, approvalId, body.approved, body.input, reason)
      : engine.resolveApproval(runId, approvalId, body.approved, body.scope === 'session' ? 'session' : 'once', reason);
    if (ok === 'stale') return reply.status(409).send({ error: '原文件或工作区已变化，本次未写入。请重新审核最新内容。' });
    if (!ok) return reply.status(404).send({ error: '审批不存在或已处理' });
    return { success: true, approved: Boolean(body.approved), ...(body.scope ? { scope: body.scope } : {}), ...(reason ? { reason } : {}) };
  });

  // 清空"会话内总是允许"记忆（用户反悔通道）
  app.delete('/api/approvals/session-rules', async () => {
    const cleared = engine.clearSessionApprovalRules();
    return { success: true, cleared };
  });

  // 待审批列表（刷新页面后重取）
  app.get('/api/runs/:runId/approvals', async (request, reply) => {
    const { runId } = request.params as any;
    const run = engine.store.get(runId);
    if (!run) return reply.status(404).send({ error: 'run 不存在' });
    return { items: engine.listPendingApprovals(runId) };
  });

  // SSE — run 专用实时流
  app.get('/api/runs/:runId/stream', async (request, reply) => {
    const { runId } = request.params as { runId: string };
    const run = engine.store.get(runId);
    if (!run) return reply.status(404).send({ error: 'run 不存在' });

    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    // 先回放已持久化的事件（断线/晚加入不丢）
    const { eventBus } = await import('../event/event-bus.js');
    const writeSse = (e: any) => {
      try {
        reply.raw.write(`id: ${e.eventId ?? e.id}\n`);
        // 不发 event: 名 — 客户端 onmessage 只收无名事件（实时性修复：
        // v1 客户端按类型 addEventListener，v2 useRunStream 只挂 onmessage）
        reply.raw.write(`data: ${JSON.stringify(e)}\n\n`);
      } catch { /* 客户端已断开 */ }
    };
    // 终审 P2：回放取尾部（长 run 的 run.completed 不能被头部 2000 条挤掉）
    const maxSeq = engine.events.maxSeq(runId);
    const after = Number((request.query as { afterSeq?: string }).afterSeq);
    const cursor = Number.isSafeInteger(after) && after <= maxSeq ? after : 0;
    for (const e of engine.events.listByRun(runId, Math.max(0, cursor, maxSeq - 2000), 2000)) writeSse(e);

    const handler = (event: any) => {
      if (event.taskId !== runId) return;
      // 总线另有自己的事件 ID。SSE 与回放必须共用落库身份，断线补拉才能定序去重。
      const { __runEventId, __runSeq, ...payload } = event.payload ?? {};
      writeSse({ ...event, runId, agentId: payload.agentId ?? 'main', payload, ...(__runEventId ? { eventId: __runEventId, seq: __runSeq } : {}) });
    };
    eventBus.on('*', handler);

    const heartbeat = setInterval(() => {
      try { reply.raw.write(': heartbeat\n\n'); } catch { /* ignore */ }
    }, 25000);

    request.raw.on('close', () => {
      clearInterval(heartbeat);
      eventBus.off('*', handler);
    });
    // 半开连接：socket error 也要清理（否则 handler 泄漏）
    request.raw.on('error', () => {
      clearInterval(heartbeat);
      eventBus.off('*', handler);
    });
  });

  // ── 产物清单（回复底部的"本次生成文件"chips 数据源）──────────────────

  /** 从 run 事件流提取产物（去重，保序） */
  const artifactsOfRun = (events: Array<{ payload: Record<string, any> }>): Array<{ name: string; rel: string; action?: string }> => {
    const seen = new Set<string>();
    const out: Array<{ name: string; rel: string; action?: string }> = [];
    for (const e of events) {
      const p = e.payload;
      const rel = String(p?.rel ?? p?.path ?? '').split('\\').join('/');
      if (!rel || seen.has(rel)) continue;
      seen.add(rel);
      out.push({ name: String(p?.name ?? rel.split('/').pop()), rel, ...(p?.action ? { action: String(p.action) } : {}) });
    }
    return out;
  };

  app.get('/api/runs/:runId/download', async (request, reply) => {
    const { runId } = request.params as { runId: string };
    const run = engine.store.get(runId);
    const file = engine.events.listArtifacts(runId).find(e => e.payload.action === 'download')?.payload;
    const text = run?.final_content;
    if (!text || run?.status !== 'completed' || !file || !Number.isInteger(file.start) || !Number.isInteger(file.end)
      || file.start < 0 || file.end <= file.start || file.end > text.length || typeof file.name !== 'string') {
      return reply.code(404).send({ error: '没有可下载的交付文件' });
    }
    const content = text.slice(file.start, file.end);
    reply.header('Cache-Control', 'no-store');
    if ((request.query as { preview?: string }).preview === '1') {
      return { kind: 'text', name: file.name, content: content.slice(0, MAX_PREVIEW_TEXT), truncated: content.length > MAX_PREVIEW_TEXT,
        size: Buffer.byteLength(content), rawUrl: '/api/runs/' + encodeURIComponent(runId) + '/download' };
    }
    return reply.type('application/octet-stream').header('X-Content-Type-Options', 'nosniff')
      .header('Content-Disposition', attachmentDisposition(file.name)).send(Buffer.from(content));
  });

  app.get('/api/runs/:runId/artifacts', async (request, reply) => {
    const { runId } = request.params as any;
    if (!engine.store.get(runId)) return reply.status(404).send({ error: 'run 不存在' });
    return { items: artifactsOfRun(engine.events.listArtifacts(runId)) };
  });

  app.get('/api/sessions/:sessionId/artifacts', async (request) => {
    const { sessionId } = request.params as any;
    const events = engine.events.listSessionFiles(sessionId);
    const artifacts = new Map<string, typeof events>();
    const filesByRun: Record<string, string[]> = {};
    for (const e of events) {
      if (e.type === 'run.created') {
        const files = e.payload.files;
        if (Array.isArray(files) && files.length) filesByRun[e.runId] = files;
      } else {
        if (!artifacts.has(e.runId)) artifacts.set(e.runId, []);
        artifacts.get(e.runId)!.push(e);
      }
    }
    const byRun = Object.fromEntries([...artifacts].map(([id, rows]) => [id, artifactsOfRun(rows)]));
    return { byRun, filesByRun };
  });
}
