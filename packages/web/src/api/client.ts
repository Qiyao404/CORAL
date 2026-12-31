const BASE_URL = '/api';

/** 技能提议改动说明里的一条：文字由界面按中英文字典渲染（code + params） */
export type ExplainNoticeCode =
  | 'NEW_SKILL' | 'DRAFT_INVALID' | 'MODEL_VISIBLE_CHANGED' | 'MODEL_VISIBLE_UNCHANGED' | 'BODY_IS_THE_INSTRUCTION'
  | 'PARAM_ADDED' | 'PARAM_REMOVED' | 'PARAM_NOT_READ_BY_SCRIPT' | 'EFFECT_ADDED' | 'EFFECT_REMOVED'
  | 'DESCRIPTION_TOO_LONG' | 'SCRIPT_ENTRY_CHANGED' | 'SCRIPT_MISSING' | 'VERSION_UNCHANGED';
export interface ExplainNotice { code: ExplainNoticeCode; level: 'info' | 'warn'; params?: Record<string, string> }
/** 记忆合并的预演报告（服务端只看、不落盘的那份）：ok = 可以落盘；warn = 可以落盘但有要提醒的；reject = 不该落盘 */
export interface MergePreview {
  sourceChars: number;
  mergedChars: number;
  lengthOk: boolean;
  coverage: { total: number; kept: number; vanished: number; recall: number };
  vanished: string[];
  maxChars: number | null;
  withinBudget: boolean;
  overChars: number;
  verdict: 'ok' | 'warn' | 'reject';
  problems: string[];
  warnings: string[];
}
/** 技能采纳记录：采纳一份技能提议时填的理由，和采纳后是哪一版（版本号 + 清单哈希）绑在一起 */
export interface SkillAdoption {
  skillName: string;
  kind: 'skill_revision' | 'skill_new';
  proposalId: string;
  runId: string;
  decidedAt: string;
  /** 用户填的采纳理由（可空） */
  reason: string;
  version: string;
  contentHash: string;
  previousVersion: string | null;
  backupFile: string | null;
}
/** 采纳之前平台算出来的事实：模型看得到的部分变了没有、清单各部分的变化、风险、怎么回滚 */
export interface SkillChangeExplanation {
  kind: 'skill_revision' | 'skill_new';
  skillName: string;
  modelVisible: boolean;
  parts: { description: boolean; inputSchema: boolean; effects: boolean; body: boolean; version: boolean };
  before: { version: string; description: string; inputSchema: Record<string, any> } | null;
  after: { version: string; description: string; inputSchema: Record<string, any>; executionMode: string };
  lines: { added: number; removed: number };
  notices: ExplainNotice[];
  rollback: { historyVersions: number };
}

interface RequestOptions extends RequestInit {
  /**
   * 编辑 / 删除内置 Skill 时传技能名：先取一枚服务端签发的一次性令牌（绑定技能与动作、用一次就作废），
   * 再随请求带上。用户自己的技能不传。
   */
  confirmBuiltin?: string;
  /** raw response（不解析 JSON） */
  raw?: boolean;
  /** 终审 P1：超时毫秒（默认 30s；长操作如 AI 编排/技能测试/上传传 120000-300000） */
  timeoutMs?: number;
}

async function request<T>(url: string, options?: RequestOptions): Promise<T> {
  // 仅当请求带 body 时才声明 application/json
  // 否则 Fastify 看到 Content-Type: application/json 但 body 为空会返回 415
  // （影响 commitBuilder / cancelTask / activateLlmConfig 等无 body 的 POST 调用）
  const headers: Record<string, string> = {
    ...(options?.headers as Record<string, string> | undefined),
  };
  if (options?.body !== undefined && options?.body !== null) {
    headers['Content-Type'] = headers['Content-Type'] || 'application/json';
  }
  if (options?.confirmBuiltin) {
    // 先取令牌再发真正的请求；取不到（服务端拒绝、网络失败）就直接抛出去，后面的请求不发
    const action = String(options.method ?? 'GET').toUpperCase() === 'DELETE' ? 'delete' : 'edit';
    const issued = await request<{ token: string }>(`/skills/${encodeURIComponent(options.confirmBuiltin)}/confirm-token`, {
      method: 'POST',
      body: JSON.stringify({ action }),
      ...(options.signal ? { signal: options.signal } : {}),
      ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
    });
    headers['X-Confirm-Token'] = issued.token;
  }
  const res = await fetch(`${BASE_URL}${url}`, {
    ...options,
    headers,
    // 终审 P1：调用方 signal 优先；默认 30s 但长操作（AI 编排/技能测试/上传）可覆盖
    signal: options?.signal ?? AbortSignal.timeout(options?.timeoutMs ?? 30_000),
  });
  if (!res.ok) {
    const error = await res.json().catch(() => ({ error: '请求失败' }));
    const err = new Error(error.error || `HTTP ${res.status}`) as any;
    err.status = res.status;
    err.code = error.code;
    throw err;
  }
  if (options?.raw) return (res as unknown) as T;
  return res.json();
}

export const api = {
  // 系统
  health: () => request<any>('/health'),
  config: () => request<any>('/config'),
  stats: () => request<any>('/stats?includeRuns=true'),
  // 斜杠命令目录（输入 "/" 时的自动补全弹窗数据源）
  commands: () => request<{ items: Array<{ name: string; description: string; argumentHint?: string }> }>('/commands'),
  // 运行预算（设置页）
  getRunBudget: () => request<any>('/settings/run-budget'),
  saveRunBudget: (payload: { maxTokens?: number | null; maxSteps?: number | null; maxSpawns?: number | null; askUserTimeoutMin?: number; verificationEnabled?: boolean; entityIndexEnabled?: boolean; entityIndexThreshold?: number }) =>
    request<any>('/settings/run-budget', { method: 'PUT', body: JSON.stringify(payload) }),
  // 联网访问策略（设置页「联网访问」）：联网工具能否访问本机 / 内网地址
  getHttpFetchPolicy: () => request<{ allowPrivate: boolean; allowedHosts: string[] }>('/settings/http-fetch'),
  saveHttpFetchPolicy: (payload: { allowPrivate?: boolean; allowedHosts?: string[] }) =>
    request<{ allowPrivate: boolean; allowedHosts: string[] }>('/settings/http-fetch', { method: 'PUT', body: JSON.stringify(payload) }),
  // 会话产物（回复底部的"本次生成文件"chips）
  sessionArtifacts: (sessionId: string) =>
    request<{ byRun: Record<string, Array<{ name: string; rel: string; action?: string }>>; filesByRun?: Record<string, string[]> }>(`/sessions/${encodeURIComponent(sessionId)}/artifacts`),
  // 工作区文件预览（文本/docx 提取/pdf 原始流等）
  previewAnswer: (runId: string) => request<any>(`/runs/${encodeURIComponent(runId)}/download?preview=1`),
  previewFile: (workspaceId: string, path: string) =>
    request<any>(`/workspaces/${workspaceId}/preview?path=${encodeURIComponent(path)}`),
  // 递归列出工作区文件（@ 引用选择器）
  workspaceFiles: (workspaceId: string) =>
    request<{ items: Array<{ name: string; rel: string; size: number }> }>(`/workspaces/${workspaceId}/files`),
  // 提示词优化（输入框 ✨ 按钮）
  optimizePrompt: (text: string) =>
    request<{ optimized: string }>('/prompt-optimize', { method: 'POST', body: JSON.stringify({ text }) }),
  // 个性化（6 维度"越用越懂你"，默认全关）
  getPersonalization: () => request<any>('/personalization'),
  savePersonalization: (settings: Record<string, boolean>) =>
    request<any>('/personalization', { method: 'PUT', body: JSON.stringify(settings) }),
  resetPersonalization: () => request<any>('/personalization/reset', { method: 'POST' }),

  // 钩子（外部命令守卫）管理页
  getHooks: () => request<{
    configPath: string;
    events: string[];
    hooks: Record<string, Array<{ matcher?: string; command: string; timeout?: number; enabled?: boolean }>>;
    recent: Array<{ ts: number; event: string; tool?: string; durationMs: number; decision: string; reason?: string; matched: number; failed: number }>;
  }>('/hooks'),
  saveHooks: (hooks: Record<string, Array<{ matcher?: string; command: string; timeout?: number; enabled?: boolean }>>) =>
    request<{ saved: boolean }>('/hooks', { method: 'PUT', body: JSON.stringify({ hooks }) }),
  testHook: (payload: { event: string; command: string; timeout?: number }) =>
    request<{ exitCode: number | null; durationMs: number; decision: string; reason?: string; stdoutTail: string; stderrTail: string; timedOut: boolean }>('/hooks/test', {
      method: 'POST',
      body: JSON.stringify(payload),
      timeoutMs: 60_000,
    }),

  // 演化提议（技能修订/新技能/画像 — 自进化闭环的人审面）
  getEvolutionProposals: (status?: 'pending' | 'accepted' | 'rejected') =>
    // experienceStale：经验条目带的技能指纹和现在的技能对不上（起草后技能改过）；老提议没有这个字段
    request<{ items: Array<{ id: string; kind: 'skill_revision' | 'skill_new' | 'profile_update'; runId: string; skillName?: string; rationale: string; content: unknown; status: string; createdAt: string; experienceStale?: boolean }>; pending: number }>(
      `/evolution/proposals${status ? `?status=${status}` : ''}`),
  /** reason：裁决时填的一句理由（可留空）。没填就不带这个键——服务端收到的形状与从前一致 */
  decideEvolutionProposal: (id: string, accept: boolean, opts?: { reason?: string }) =>
    request<{ ok: boolean; message: string }>(`/evolution/proposals/${id}/decide`, {
      method: 'POST',
      body: JSON.stringify(opts?.reason ? { accept, reason: opts.reason } : { accept }),
    }),
  /** 技能提议的改动说明：采纳之前给用户看的事实（平台算出来的，只读） */
  getEvolutionProposalExplanation: (id: string) =>
    request<{ explanation: SkillChangeExplanation }>(`/evolution/proposals/${encodeURIComponent(id)}/explain`),

  // 技能版本历史与回滚（演化提议的安全网）
  getSkillHistory: (name: string) =>
    // adoptions：这个技能的采纳记录（老服务端不返回这个字段 → 当作没有）
  request<{ skill: string; currentChars: number; versions: Array<{ file: string; mtime: string; content: string; diff: string; origin?: string }>; adoptions?: SkillAdoption[] }>(`/skills/${name}/history`),
  rollbackSkill: (name: string, file: string) =>
    request<{ ok: boolean; restoredFrom: string; backedUpAs: string; note?: string }>(`/skills/${name}/rollback`, {
      method: 'POST',
      body: JSON.stringify({ file }),
    }),

  // 长期记忆多文件合并（LLM 全保留整理，原文件备份进 .history/）
  auditMemory: () =>
    request<{ audited: number; consistent: number; contradictory: number; unverified: number; proposals: number; skipped?: string }>('/memory/audit', { method: 'POST' }),
  mergeMemory: (names: string[], target?: string, extra?: { maxChars?: number; merged?: string }) =>
    request<{ merged: string; mergedChars: number; removed: string[]; backupDir: string; preview: MergePreview }>('/memory/merge', {
      method: 'POST',
      body: JSON.stringify({ names, ...(target ? { target } : {}), ...(extra?.maxChars ? { maxChars: extra.maxChars } : {}), ...(extra?.merged ? { merged: extra.merged } : {}) }),
      timeoutMs: 120_000,
    }),
  // 合并预演（只看、不落盘）：真的调模型出合并稿并给出报告；确认后再带着这份稿子去合并
  previewMemoryMerge: (names: string[], target?: string) =>
    request<{ merged: string; preview: MergePreview }>('/memory/merge/preview', {
      method: 'POST',
      body: JSON.stringify({ names, ...(target ? { target } : {}) }),
      timeoutMs: 120_000,
    }),

  // 撤销最近一次记忆合并：被并入的文件从备份恢复，目标文件回到合并前（撤销本身可回滚）
  undoMemoryMerge: () =>
    request<{ undone: false } | { undone: true; target: string; restored: string[]; skipped: string[] }>('/memory/merge/undo', {
      method: 'POST',
    }),

  // 人工盖章：把一条记忆标为"用户已确认"（只动头部标记，正文不变）
  reviewMemory: (name: string) =>
    request<{ reviewed: string; trust: string }>('/memory/review', {
      method: 'POST',
      body: JSON.stringify({ name }),
    }),

  // LLM 配置
  listLlmConfigs: () => request<any>('/llm/configs'),
  saveLlmConfig: (payload: {
    profileId?: string;
    name: string;
    provider?: 'openai-compat' | 'anthropic';
    baseUrl: string;
    model: string;
    apiKey?: string;
    setActive?: boolean;
    /** 自建 / 私有部署端点（可选）：省略 = 保持原值；null = 清掉 */
    caCert?: string | null;
    extraBody?: Record<string, unknown> | null;
    /** 单价（可选，美元 / 百万 token）：省略 = 保持原值；null = 清掉（不估算费用） */
    pricing?: { input: number; cachedInput?: number; output: number } | null;
  }) =>
    request<any>('/llm/configs', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),
  activateLlmConfig: (profileId: string) =>
    request<any>(`/llm/configs/${profileId}/activate`, { method: 'POST' }),
  deleteLlmConfig: (profileId: string) =>
    request<any>(`/llm/configs/${profileId}`, { method: 'DELETE' }),

  // 任务
  createTask: (goal: string, constraints?: any) =>
    request<any>('/tasks', {
      method: 'POST',
      body: JSON.stringify({ goal, constraints }),
    }),
  listTasks: (params?: { follow?: boolean; status?: string; limit?: number; offset?: number; q?: string }) => {
    const qs = new URLSearchParams({ includeRuns: 'true' });
    if (params?.follow) qs.set('follow', 'true');
    if (params?.q) qs.set('q', params.q);
    if (params?.offset) qs.set('offset', String(params.offset));
    if (params?.status) qs.set('status', params.status);
    if (params?.limit) qs.set('limit', String(params.limit));
    return request<any>(`/tasks?${qs}`);
  },
  getTask: (taskId: string) => request<any>(`/tasks/${taskId}`),
  cancelTask: (taskId: string) =>
    request<any>(`/tasks/${taskId}/cancel`, { method: 'POST' }),

  // 聊天
  chat: (message: string) =>
    request<any>('/chat', {
      method: 'POST',
      body: JSON.stringify({ message }),
    }),

  // Skills
  listSkills: (params?: { source?: 'builtin' | 'user'; domain?: string; status?: string }) => {
    const qs = new URLSearchParams();
    if (params?.source) qs.set('source', params.source);
    if (params?.domain) qs.set('domain', params.domain);
    if (params?.status) qs.set('status', params.status);
    return request<any>(`/skills?${qs}`);
  },
  getSkill: (name: string, full = false) => request<any>(`/skills/${name}${full ? '?full=1' : ''}`),
  testSkill: (name: string, input: any, companyProfileOverride?: any) =>
    request<any>(`/skills/${name}/test`, {
      method: 'POST',
      body: JSON.stringify({ input, companyProfileOverride }),
    }),
  updateSkill: (name: string, payload: { frontmatter: any; promptContent: string; referenceContent?: string; scriptContent?: string }, confirmBuiltin?: string) =>
    request<any>(`/skills/${name}`, {
      method: 'PUT',
      body: JSON.stringify(payload),
      confirmBuiltin,
    }),
  deleteSkill: (name: string, opts: { physical?: boolean; confirmBuiltin?: string } = {}) =>
    request<any>(`/skills/${name}${opts.physical ? '?physical=true' : ''}`, {
      method: 'DELETE',
      confirmBuiltin: opts.confirmBuiltin,
    }),
  artifactUrl: (skillName: string, path: string) =>
    `${BASE_URL}/skills/${skillName}/artifacts?path=${encodeURIComponent(path)}`,

  // Skill Builder
  createBuilderSession: (userId: string = 'anonymous') =>
    request<any>('/skill-builder/sessions', {
      method: 'POST',
      body: JSON.stringify({ userId }),
    }),
  getBuilderSession: (sessionId: string) => request<any>(`/skill-builder/sessions/${sessionId}`),
  listBuilderSessions: (userId?: string) => {
    const qs = userId ? `?userId=${userId}` : '';
    return request<any>(`/skill-builder/sessions${qs}`);
  },
  sendBuilderMessage: (sessionId: string, content: string) =>
    request<any>(`/skill-builder/sessions/${sessionId}/messages`, {
      method: 'POST',
      body: JSON.stringify({ content }),
    }),
  patchBuilderDraft: (sessionId: string, patch: Record<string, any>) =>
    request<any>(`/skill-builder/sessions/${sessionId}/draft`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  getBuilderPreview: (sessionId: string) =>
    request<any>(`/skill-builder/sessions/${sessionId}/preview`),
  commitBuilder: (sessionId: string, overwrite = false) =>
    request<any>(`/skill-builder/sessions/${sessionId}/commit${overwrite ? '?overwrite=true' : ''}`, {
      method: 'POST',
    }),
  cancelBuilder: (sessionId: string) =>
    request<any>(`/skill-builder/sessions/${sessionId}`, { method: 'DELETE' }),

  // 公司画像
  getCompanyProfile: () => request<any>('/company-profile'),
  putCompanyProfile: (payload: any) =>
    request<any>('/company-profile', {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),
  resetCompanyProfile: () =>
    request<any>('/company-profile/reset', { method: 'POST' }),

  // 事件
  listEvents: (params?: { taskId?: string; limit?: number; type?: string }) => {
    const qs = new URLSearchParams();
    if (params?.taskId) qs.set('taskId', params.taskId);
    if (params?.limit) qs.set('limit', String(params.limit));
    if (params?.type) qs.set('type', params.type);
    return request<any>(`/events?${qs}`);
  },

  // ─── M1-8：v2 Runs（Free 模式 agent 会话）────────────────
  createRun: ({ requestKey, ...payload }: { requestKey?: string; goal: string; sessionId?: string; workspaceId?: string; files?: string[]; continueSession?: boolean; extraSystem?: string; budget?: { maxSteps?: number; maxTokens?: number }; followUp?: { runId: string; action: 'continue' | 'revise' }; answerMode?: 'quick' | 'detailed' }) =>
    request<any>('/runs', {
      method: 'POST', body: JSON.stringify(payload),
      headers: requestKey ? { 'Idempotency-Key': requestKey } : undefined,
    }),
  listRuns: (params?: { sessionId?: string; status?: string; mode?: 'free' | 'graph'; limit?: number; hasSession?: boolean; summary?: boolean; offset?: number }) => {
    const qs = new URLSearchParams();
    if (params?.sessionId) qs.set('sessionId', params.sessionId);
    if (params?.status) qs.set('status', params.status);
    if (params?.limit) qs.set('limit', String(params.limit));
    if (params?.hasSession) qs.set('hasSession', 'true');
    if (params?.summary) qs.set('summary', 'true');
    if (params?.mode) qs.set('mode', params.mode);
    if (params?.offset) qs.set('offset', String(params.offset));
    return request<any>(`/runs?${qs}`);
  },
  getRun: (runId: string) => request<any>(`/runs/${runId}`),
  getRunEvents: (runId: string, afterSeq = 0) =>
    request<any>(`/runs/${runId}/events?afterSeq=${afterSeq}&limit=500`),
  cancelRun: (runId: string) =>
    request<any>(`/runs/${runId}/cancel`, { method: 'POST' }),
  // 验证工程：一错一规（人工采纳检查行进工作区 CHECKS.md）
  promoteCheck: (runId: string, line: string) =>
    request<{ ok: boolean; message: string }>(`/runs/${runId}/checks/promote`, {
      method: 'POST',
      body: JSON.stringify({ line }),
    }),
  // 记忆实体索引：存量补建（人工触发）
  backfillMemoryEntities: () =>
    request<{ files: number; entities: number; summary: { entityCount: number; fileCount: number } }>('/memory/entities/backfill', { method: 'POST' }),
  // 反问（ask_user）：待答问题与作答
  listRunQuestions: (runId: string) =>
    request<{ items: Array<{ questionId: string; question: string; options: Array<{ label: string; description?: string; recommended?: boolean }>; allowMultiple: boolean }> }>(`/runs/${runId}/questions`),
  answerRunQuestion: (runId: string, questionId: string, body: { choice?: number[]; free?: string }) =>
    request<{ ok: boolean; message: string }>(`/runs/${runId}/questions/${questionId}/answer`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  // 运行中用户补充：默认（inject）进入注入邮箱，下一步边界送达模型；
  // mode='interrupt'（B8）收下补充并打断当前这一步（在途的模型 / 工具调用作废，任务不结束）
  injectRunInput: (runId: string, content: string, report = false, mode?: 'interrupt') =>
    request<{ ok: boolean; message: string; queued: number; interrupted?: boolean }>(`/runs/${runId}/input`, {
      method: 'POST',
      body: JSON.stringify({ content, ...(report ? { report } : {}), ...(mode ? { mode } : {}) }),
    }),
  // 中途换模型（B9）：下一个步边界起，这个任务的主循环改用指定配置
  switchRunModel: (runId: string, modelProfileId: string) =>
    request<{ ok: boolean; model: string; message: string }>(`/runs/${runId}/switch-model`, {
      method: 'POST',
      body: JSON.stringify({ modelProfileId }),
    }),
  deleteRun: (runId: string) =>
    request<any>(`/runs/${runId}`, { method: 'DELETE' }),
  deleteSession: (sessionId: string) =>
    request<any>(`/sessions/${sessionId}`, { method: 'DELETE' }),
  // reason = 拒绝时留的说明（"拒绝并说明"）：原样交给服务端，由它回给模型
  resolveApproval: (runId: string, approvalId: string, approved: boolean, input?: Record<string, any>, reason?: string) =>
    request<any>(`/runs/${runId}/approvals/${approvalId}`, {
      method: 'POST',
      body: JSON.stringify({ approved, ...(input ? { input } : {}), ...(!approved && reason && reason.trim() ? { reason: reason.trim() } : {}) }),
    }),

  // ─── M2：Graph 模式 ───────────────────────────────────────
  createGraphRun: ({ requestKey, ...payload }: { requestKey?: string; goal: string; graph: string; input?: Record<string, any>; workspaceId?: string }) =>
    request<any>('/runs', {
      method: 'POST',
      headers: requestKey ? { 'Idempotency-Key': requestKey } : undefined,
      body: JSON.stringify({ ...payload, mode: 'graph' }),
    }),
  validateGraph: (graph: string) =>
    request<any>('/graphs/validate', { method: 'POST', body: JSON.stringify({ graph }) }),
  compileGraph: (goal: string) =>
    request<any>('/graphs/compile', { method: 'POST', body: JSON.stringify({ goal }), timeoutMs: 180_000 }), // AI 编排含自愈重试
  listResumable: () => request<any>('/runs/graph/resumable'),
  resumeRun: (runId: string) => request<any>(`/runs/${runId}/resume`, { method: 'POST' }),
  listPendingApprovals: (details = false) => request<any>('/approvals/pending' + (details ? '?details=true' : '')),
  /** 跨任务的待回答问题（控制台"等你拍板"）：只列"等你处理"的任务里还没答的 */
  listPendingQuestions: () => request<{ items: Array<{ runId: string; goal: string; sessionId: string | null; questionId: string; question: string; options: unknown[]; allowMultiple: boolean }> }>('/questions/pending'),
  // ─── 上下文用量 ────────────────────────────────────────────
  getSessionContextUsage: (sessionId: string) => request<any>(`/sessions/${sessionId}/context-usage`),
  // ─── 个人画像 ───────────────────────────────────────────
  getUserProfile: () => request<any>('/user-profile'),
  putUserProfile: (payload: any) =>
    request<any>('/user-profile', { method: 'PUT', body: JSON.stringify(payload) }),
  resetUserProfile: () =>
    request<any>('/user-profile/reset', { method: 'POST' }),

  // ─── M3：连接器（MCP + 触发器）────────────────────────────
  listMcpServers: () => request<any>('/mcp/servers'),
  addMcpServer: (payload: { name: string; transport: 'stdio' | 'http'; command?: string; args?: string[]; url?: string; env?: Record<string, string> }) =>
    request<any>('/mcp/servers', { method: 'POST', body: JSON.stringify(payload) }),
  toggleMcpServer: (id: string, enabled: boolean) =>
    request<any>(`/mcp/servers/${id}`, { method: 'PATCH', body: JSON.stringify({ enabled }) }),
  reconnectMcpServer: (id: string) =>
    request<any>(`/mcp/servers/${id}/reconnect`, { method: 'POST' }),
  deleteMcpServer: (id: string) =>
    request<any>(`/mcp/servers/${id}`, { method: 'DELETE' }),
  getMcpClientConfig: () => request<any>('/mcp/client-config'),
  listTriggers: () => request<any>('/triggers'),
  // ─── M4-1：Time-Travel ───────────────────────────────────
  getRunCheckpoints: (runId: string) => request<any>(`/runs/${runId}/checkpoints`),
  /** 证据库里的一条记录（工具结果太长时存的全文），按页取 */
  getRunEvidence: (runId: string, evidenceId: string, offset = 0, limit = 60000) =>
    request<{ record: { id: string; tool: string; chars: number }; page: string; offset: number; limit: number; hasMore: boolean }>(
      `/runs/${runId}/evidence/${encodeURIComponent(evidenceId)}?offset=${offset}&limit=${limit}`),
  forkRun: (runId: string, fromSeq: number, instruction?: string) =>
    request<any>(`/runs/${runId}/fork`, {
      method: 'POST',
      body: JSON.stringify({ fromSeq, ...(instruction ? { instruction } : {}) }),
    }),
  // 触发器（2026-12-18 三条护栏）：创建时可带单轮时限；可改时限；可查逐次执行记录（发射 / 跳过 / 失败 / 超时）
  createTrigger: (payload: { name: string; kind: string; spec: string; action: { mode: string; goal: string; sessionId?: string; freshSession?: boolean }; maxDurationMin?: number | null }) =>
    request<any>('/triggers', { method: 'POST', body: JSON.stringify(payload) }),
  setTriggerLimit: (id: string, maxDurationMin: number | null) =>
    request<any>(`/triggers/${id}`, { method: 'PATCH', body: JSON.stringify({ maxDurationMin }) }),
  /** 所有触发器的执行记录合在一起（新的在前）；status 可筛 */
  listAllTriggerExecutions: (opts: { limit?: number; status?: 'started' | 'skipped' | 'failed' | 'timed_out' } = {}) => {
    const qs = new URLSearchParams();
    if (opts.limit) qs.set('limit', String(opts.limit));
    if (opts.status) qs.set('status', opts.status);
    return request<{ items: Array<{ id: string; scheduleId: string; triggerName: string; triggerEnabled: boolean; firedAt: string; runId: string | null; status: string; detail: string | null; durationMs: number | null }> }>(
      `/triggers/executions${qs.toString() ? `?${qs}` : ''}`);
  },
  listTriggerExecutions: (id: string, limit = 20) =>
    request<{ items: Array<{ firedAt: string; runId: string | null; status: string; detail: string | null }> }>(`/triggers/${id}/executions?limit=${limit}`),
  editRepeat: (id: string, data: { name: string; spec: string; goal: string }) =>
    request<any>(`/triggers/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(data) }),
  toggleTrigger: (id: string, enabled: boolean) =>
    request<any>(`/triggers/${id}`, { method: 'PATCH', body: JSON.stringify({ enabled }) }),
  deleteTrigger: (id: string) =>
    request<any>(`/triggers/${id}`, { method: 'DELETE' }),

  // ─── M1-10：工作区 ────────────────────────────────────────
  listWorkspaces: () => request<any>('/workspaces'),
  setFileApproval: (autoApproveFiles: boolean) => request<{ autoApproveFiles: boolean }>('/settings/file-approval', {
    method: 'PUT', body: JSON.stringify({ autoApproveFiles }),
  }),
  createWorkspace: (payload: { name: string; dir: string; permission?: string }) =>
    request<any>('/workspaces', { method: 'POST', body: JSON.stringify(payload) }),
  activateWorkspace: (id: string) =>
    request<any>(`/workspaces/${id}/activate`, { method: 'POST' }),
  updateWorkspace: (id: string, patch: { name?: string; permission?: string }) =>
    request<any>(`/workspaces/${id}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  deleteWorkspace: (id: string) =>
    request<any>(`/workspaces/${id}`, { method: 'DELETE' }),

  // ─── 创新点：上传 / 记忆 / 导出 ──────────────────────────
  uploadWorkspaceFile: (id: string, path: string, content: string, encoding?: 'base64') =>
    request<any>(`/workspaces/${id}/files`, { method: 'POST', body: JSON.stringify({ path, content, encoding, createOnly: true }) }),
  listWorkspaceFiles: (id: string) => request<any>(`/workspaces/${id}/files`),
  listMemory: () => request<any>('/memory'),
  getMemory: (name: string) => request<any>(`/memory/${encodeURIComponent(name)}`),
  saveMemory: (name: string, content: string) =>
    request<any>(`/memory/${encodeURIComponent(name)}`, { method: 'PUT', body: JSON.stringify({ content }) }),
  deleteMemory: (name: string) =>
    request<any>(`/memory/${encodeURIComponent(name)}`, { method: 'DELETE' }),
};
