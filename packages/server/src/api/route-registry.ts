/**
 * 路由分级登记表。
 *
 * 每一条 /api 路由都必须在这里登记，三选一：
 *  · read    —— 只读（GET / HEAD），不改任何东西；
 *  · write   —— 会改东西（或会花钱、会执行命令）。运行时自己发出的请求（带自我标记）一律不许调到它们；
 *  · retired —— 已退役：路径照旧占着，请求打回来是 410 + 由什么取代 + 下一步怎么做（见下面的 RETIRED_ROUTES）。
 *
 * 由 api/__tests__/route-registry.test.ts 守着：没登记 → 红；登记了但路由已经删了 → 红；
 * 分级和方法对不上（把写接口登记成读）→ 红；每一条 write 路由都必须真的拒绝带标记的请求。
 * 新加接口：在 api/index.ts 里注册，再到这里登记一行。不登记，测试会把你没登记的那几行原样打出来。
 *
 * 条数由测试清点（加接口、删接口之后不用回来改这里的数字）。
 */
export type RouteClass = 'read' | 'write' | 'retired';

/** 退役接口的说明（B10）：由什么取代、下一步怎么做——不硬报错，把人送到新去处 */
export interface RetiredRouteInfo {
  replacedBy: string;
  nextStep: string;
}

export const ROUTE_RETIRED_CODE = 'ROUTE_RETIRED';

/**
 * 退役的接口（B10）：删接口时不要直接删——老脚本 / 老客户端还会来调。在这里登记（登记表里同一路径写 'retired'），
 * 它继续占着路径，打过来一律 410 并带上由什么取代、下一步怎么做。
 * 目前为空：仓库历史上还没有删过接口。
 */
export const RETIRED_ROUTES: Readonly<Record<string, RetiredRouteInfo>> = {};

/**
 * 退役清单与登记表必须一致：清单里的每一条在登记表里都得是 'retired'，反过来也一样——
 * 对不上直接抛错：启动失败好过悄悄 404。
 */
export function assertRetiredRoutesConsistent(
  retired: Readonly<Record<string, RetiredRouteInfo>> = RETIRED_ROUTES,
  registry: Readonly<Record<string, RouteClass>> = ROUTE_REGISTRY,
): void {
  for (const key of Object.keys(retired)) {
    if (registry[key] !== 'retired') throw new Error(`退役清单里的 ${key} 在登记表里不是 'retired'——两边要一起改`);
  }
  for (const key of Object.keys(registry)) {
    if (registry[key] === 'retired' && !(key in retired)) throw new Error(`登记表里的 ${key} 写的是 'retired'，但退役清单里没有它`);
  }
}

/**
 * 把退役接口挂上去（api/index.ts 在全部路由注册完之后调用）。
 */
export function registerRetiredRoutes(
  app: { route(opts: { method: string; url: string; handler: (req: unknown, reply: { status(code: number): { send(body: unknown): unknown } }) => void }): unknown },
  retired: Readonly<Record<string, RetiredRouteInfo>> = RETIRED_ROUTES,
): void {
  for (const [key, info] of Object.entries(retired)) {
    const method = key.slice(0, key.indexOf(' '));
    const url = key.slice(key.indexOf(' ') + 1);
    app.route({
      method,
      url,
      handler: (_req, reply) => reply.status(410).send({
        error: `这个接口已经退役（${key}）。由什么取代：${info.replacedBy}。下一步：${info.nextStep}`,
        code: ROUTE_RETIRED_CODE,
        route: key,
        replacedBy: info.replacedBy,
        nextStep: info.nextStep,
      }),
    });
  }
}

export const ROUTE_REGISTRY: Readonly<Record<string, RouteClass>> = {
  'DELETE /api/approvals/session-rules': 'write',
  'DELETE /api/llm/configs/:profileId': 'write',
  'DELETE /api/mcp/servers/:id': 'write',
  'DELETE /api/memory/:name': 'write',
  'DELETE /api/runs/:runId': 'write',
  'DELETE /api/sessions/:sessionId': 'write',
  'DELETE /api/skill-builder/sessions/:sessionId': 'write',
  'DELETE /api/skills/:name': 'write',
  'DELETE /api/triggers/:id': 'write',
  'DELETE /api/workspaces/:id': 'write',
  'GET /api/agents': 'read',
  'GET /api/approvals/pending': 'read',
  'GET /api/commands': 'read',
  'GET /api/company-profile': 'read',
  'GET /api/config': 'read',
  'GET /api/events': 'read',
  // 事件流（SSE）：只读长连接
  'GET /api/events/stream': 'read',
  'GET /api/evolution/proposals': 'read',
  'GET /api/evolution/proposals/:id/explain': 'read',
  'GET /api/habits': 'read',
  'GET /api/health': 'read',
  'GET /api/hooks': 'read',
  'GET /api/llm/configs': 'read',
  'GET /api/mcp/client-config': 'read',
  'GET /api/mcp/servers': 'read',
  'GET /api/memory': 'read',
  'GET /api/memory/:name': 'read',
  'GET /api/personalization': 'read',
  // 跨 run 的待回答问题（控制台"等你拍板"）：只读
  'GET /api/questions/pending': 'read',
  'GET /api/runs': 'read',
  'GET /api/runs/:runId': 'read',
  'GET /api/runs/:runId/approvals': 'read',
  'GET /api/runs/:runId/artifacts': 'read',
  'GET /api/runs/:runId/download': 'read',
  'GET /api/runs/:runId/checkpoints': 'read',
  'GET /api/runs/:runId/events': 'read',
  'GET /api/runs/:runId/evidence': 'read',
  'GET /api/runs/:runId/evidence/:id': 'read',
  'GET /api/runs/:runId/export.md': 'read',
  'GET /api/runs/:runId/export.trajectory.jsonl': 'read',
  'GET /api/runs/:runId/questions': 'read',
  // 运行事件流（SSE）：只读长连接
  'GET /api/runs/:runId/stream': 'read',
  'GET /api/runs/graph/resumable': 'read',
  'GET /api/sessions/:sessionId/artifacts': 'read',
  'GET /api/sessions/:sessionId/context-usage': 'read',
  'GET /api/settings/http-fetch': 'read',
  'GET /api/settings/run-budget': 'read',
  'GET /api/skill-builder/sessions': 'read',
  'GET /api/skill-builder/sessions/:sessionId': 'read',
  'GET /api/skill-builder/sessions/:sessionId/preview': 'read',
  'GET /api/skills': 'read',
  'GET /api/skills/:name': 'read',
  'GET /api/skills/:name/artifacts': 'read',
  'GET /api/skills/:name/history': 'read',
  'GET /api/stats': 'read',
  // 只扫描、报告可清理项；真正清理是下面那条 POST
  'GET /api/system/gc': 'read',
  'GET /api/tasks': 'read',
  'GET /api/tasks/:taskId': 'read',
  // 任务事件流（SSE）：只读长连接
  'GET /api/tasks/:taskId/stream': 'read',
  'GET /api/triggers': 'read',
  // 所有触发器的执行记录合在一起（控制台"等你拍板"看失败）：只读
  'GET /api/triggers/executions': 'read',
  // 逐次执行记录（发射 / 跳过 / 失败 / 超时）：只读
  'GET /api/triggers/:id/executions': 'read',
  'GET /api/user-profile': 'read',
  'GET /api/workspaces': 'read',
  'GET /api/workspaces/:id/files': 'read',
  'GET /api/workspaces/:id/preview': 'read',
  'GET /api/workspaces/:id/raw': 'read',
  'PATCH /api/mcp/servers/:id': 'write',
  'PATCH /api/skill-builder/sessions/:sessionId/draft': 'write',
  'PATCH /api/triggers/:id': 'write',
  'PATCH /api/workspaces/:id': 'write',
  'POST /api/chat': 'write',
  'POST /api/company-profile/reset': 'write',
  'POST /api/evolution/proposals/:id/decide': 'write',
  // 纯计算，不改数据；但方法不是 GET，按 write 登记（运行时不需要经 HTTP 调它）
  'POST /api/graphs/compile': 'write',
  // 同上：纯校验，按 write 登记
  'POST /api/graphs/validate': 'write',
  'POST /api/habits/:id/adjust': 'write',
  'POST /api/habits/:id/promote': 'write',
  'POST /api/habits/distill': 'write',
  'POST /api/hooks/:id': 'write',
  // 会真的执行一条外部命令
  'POST /api/hooks/test': 'write',
  'POST /api/llm/configs': 'write',
  'POST /api/llm/configs/:profileId/activate': 'write',
  'POST /api/mcp/servers': 'write',
  'POST /api/mcp/servers/:id/reconnect': 'write',
  'POST /api/memory/audit': 'write',
  'POST /api/memory/entities/backfill': 'write',
  'POST /api/memory/merge': 'write',
  'POST /api/memory/merge/preview': 'write',
  'POST /api/memory/merge/undo': 'write',
  // 人工盖章：把一条记忆标为"用户已确认"——只有人点的这一条路能升到"已审"
  'POST /api/memory/review': 'write',
  'POST /api/personalization/reset': 'write',
  // 不改数据，但会花模型额度；运行时不该经 HTTP 调它，按 write 登记
  'POST /api/prompt-optimize': 'write',
  'POST /api/runs': 'write',
  'POST /api/runs/:runId/approvals/:approvalId': 'write',
  'POST /api/runs/:runId/cancel': 'write',
  'POST /api/runs/:runId/checks/promote': 'write',
  'POST /api/runs/:runId/fork': 'write',
  'POST /api/runs/:runId/input': 'write',
  'POST /api/runs/:runId/questions/:questionId/answer': 'write',
  'POST /api/runs/:runId/resume': 'write',
  'POST /api/runs/:runId/self-eval': 'write',
  'POST /api/runs/:runId/switch-model': 'write',
  'POST /api/skill-builder/sessions': 'write',
  'POST /api/skill-builder/sessions/:sessionId/commit': 'write',
  'POST /api/skill-builder/sessions/:sessionId/messages': 'write',
  // 取"编辑 / 删除内置技能"的二次确认令牌：用一次就作废、绑定技能与动作；运行时取不到（带标记即拒）
  'POST /api/skills/:name/confirm-token': 'write',
  'POST /api/skills/:name/rollback': 'write',
  'POST /api/skills/:name/test': 'write',
  'POST /api/skills/import': 'write',
  'POST /api/system/gc': 'write',
  'POST /api/tasks': 'write',
  'POST /api/tasks/:taskId/cancel': 'write',
  'POST /api/triggers': 'write',
  'POST /api/user-profile/reset': 'write',
  'POST /api/workspaces': 'write',
  'POST /api/workspaces/:id/activate': 'write',
  // 写工作区文件
  'POST /api/workspaces/:id/files': 'write',
  'PUT /api/company-profile': 'write',
  'PUT /api/hooks': 'write',
  'PUT /api/memory/:name': 'write',
  'PUT /api/personalization': 'write',
  'PUT /api/settings/file-approval': 'write',
  'PUT /api/settings/http-fetch': 'write',
  'PUT /api/settings/run-budget': 'write',
  'PUT /api/skills/:name': 'write',
  'PUT /api/user-profile': 'write',
};

