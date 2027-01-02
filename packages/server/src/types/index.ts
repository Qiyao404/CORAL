// CORAL 平台核心类型定义 — v1.1.0

export type TaskStatus =
  | 'created'
  | 'planning'
  | 'executing'
  | 'waiting_human'
  | 'completed'
  | 'failed'
  | 'cancelled';

export type AgentStatus =
  | 'pending'
  | 'running'
  | 'suspended'
  | 'completed'
  | 'failed'
  | 'cancelled';

export type ExecutionMode = 'llm_only' | 'script' | 'hybrid';
export type CostLevel = 'low' | 'medium' | 'high';
export type SkillStatus = 'experimental' | 'stable' | 'deprecated';
export type ScriptRuntime = 'python3' | 'node' | 'deno' | 'bash' | 'py';
export type SkillSource = 'builtin' | 'user';

export interface Task {
  taskId: string;
  userId: string;
  goal: string;
  constraints?: Record<string, any>;
  status: TaskStatus;
  currentPlanId?: string;
  result?: Record<string, any>;
  error?: Record<string, any>;
  metadata?: Record<string, any>;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
}

export interface ExecutionPlan {
  planId: string;
  taskId: string;
  version: number;
  agents: PlannedAgent[];
  edges: DependencyEdge[];
  estimatedDurationMs?: number;
  plannerModel?: string;
  plannerReasoning?: string;
  createdAt: string;
}

export interface PlannedAgent {
  agentId: string;
  name: string;
  role: string;
  assignedSkills: string[];
  skillInputTemplates: Record<string, any>;
  dependsOn: string[];
  priority: number;
  estimatedDurationMs: number;
}

export interface DependencyEdge {
  from: string;
  to: string;
  dataMapping?: Record<string, string>;
}

export interface AgentInstance {
  agentId: string;
  taskId: string;
  planId: string;
  name: string;
  role: string;
  status: AgentStatus;
  assignedSkills: string[];
  skillResults: Record<string, SkillExecutionResult>;
  dependsOn: string[];
  output?: Record<string, any>;
  error?: { code: string; message: string; retryable: boolean };
  retryCount: number;
  maxRetries: number;
  timeoutMs: number;
  suspendReason?: string;
  createdAt: string;
  startedAt?: string;
  completedAt?: string;
  suspendedAt?: string;
}

export interface SkillExecutionResult {
  success: boolean;
  data?: Record<string, any>;
  error?: {
    code: string;
    message: string;
    retryable: boolean;
    stack?: string;
  };
  artifacts?: Array<{
    type: 'text' | 'json' | 'file' | 'markdown';
    name: string;
    value: any;
  }>;
  meta: {
    durationMs: number;
    tokensUsed?: number;
    skillVersion: string;
    executionMode: string;
    sandboxUsed: boolean;
  };
}

export interface SkillExecutionRequest {
  skillName: string;
  input: Record<string, any>;
  context: SkillExecutionContext;
}

export interface SkillExecutionContext {
  taskId: string;
  agentId: string;
  userId?: string;
  sessionId?: string;
  /** 产物目录（M2：graph run 绑定工作区时注入 — 脚本经 CORAL_OUTPUT_DIR 读取） */
  outputDir?: string;
  abortSignal?: AbortSignal;
  /** 任务级公司画像覆盖（深合并优先级高于全局） */
  companyProfileOverride?: Partial<CompanyProfile>;
}

export interface ParsedSkillManifest {
  name: string;
  version: string;
  description: string;
  domain: string;
  capabilities: string[];
  inputSchema: Record<string, any>;
  outputSchema: Record<string, any>;
  executionMode: ExecutionMode;
  scriptEntry?: string;
  scriptRuntime?: ScriptRuntime;
  scriptTimeoutMs?: number;
  humanGate: boolean;
  /** 该技能的入参里包含**模型写的代码**（而非纯数据）— 必须同时声明 sandboxed（REG-22） */
  acceptsCode?: boolean;
  /** 该技能在自己的脚本里实现了执行沙箱（声明；由技能自身负责，工具层只做契约校验） */
  sandboxed?: boolean;
  /** 该技能会把来源不可控的外部内容（网页、搜索结果）带回上下文（清单字段 brings_external_content） */
  bringsExternalContent?: boolean;
  estimatedDurationMs: number;
  costLevel: CostLevel;
  status: SkillStatus;
  tags: string[];
  skillDirPath: string;
  promptContent: string;
  referenceContent?: string;
  loadedAt: string;
  /** M2-3：x-planning 扩展（graph-compiler 用：站点别名/适用场景等规划提示，内核不解释语义） */
  xPlanning?: Record<string, any>;
  fileHash: string;
  /** 整个技能目录的内容哈希（清单 + 脚本 + 参考资料；不含历史备份 / 依赖 / 缓存）——技能的版本不只在清单里 */
  contentHash: string;
  /** v1.1.0 新增 */
  source: SkillSource;
  createdBy?: string;
  creatorSessionId?: string;
  consumesCompanyProfile?: boolean;
  emptyWhen?: Array<{ field: string; op: 'eq' | 'neq' | 'lt' | 'gt'; value: any }>;
  defaultInput?: Record<string, any>;
  inputKeys?: string[];
}

export type CoralEventType =
  | 'task.created' | 'task.planning' | 'task.plan_ready'
  | 'task.executing' | 'task.completed' | 'task.failed' | 'task.cancelled'
  | 'agent.spawned' | 'agent.started' | 'agent.suspended'
  | 'agent.resumed' | 'agent.completed' | 'agent.failed' | 'agent.cancelled'
  | 'skill.executing' | 'skill.completed' | 'skill.failed'
  | 'skill.sandbox_started' | 'skill.sandbox_finished'
  | 'human_gate.waiting' | 'human_gate.approved'
  | 'human_gate.rejected' | 'human_gate.timeout'
  | 'skill.registered' | 'skill.updated' | 'skill.removed' | 'skill.reload_failed'
  | 'system.error' | 'system.warning'
  /** v1.1.0 新增：进度事件三件套 */
  | 'skill.progress' | 'skill.log' | 'skill.artifact'
  /** v1.1.0 新增：Skill Builder 多轮对话生命周期 */
  | 'skill_builder.session_started' | 'skill_builder.message'
  | 'skill_builder.draft_updated' | 'skill_builder.committed'
  | 'skill_builder.failed'
  /** v1.1.0 新增：公司画像变更 */
  | 'company_profile.updated'
  /** M1-5（§4.4 v2 事件）：run 生命周期 */
  | 'run.created' | 'run.started' | 'run.completed' | 'run.failed'
  | 'run.cancelled' | 'run.budget_exceeded'
  /** M1-3：agent loop */
  | 'loop.step_started' | 'loop.step_completed' | 'loop.context_compressed'
  | 'loop.cancelled' | 'loop.failed' | 'loop.delta' | 'loop.llm_degraded'
  /** M1-2/M1-3：工具调用与 D19 */
  | 'tool.call_started' | 'tool.call_completed' | 'tool.call_failed'
  | 'todo.updated' | 'checkpoint.created'
  /** M1-4：sub-agent 生命周期 */
  | 'subagent.started' | 'subagent.completed' | 'subagent.failed'
  /** M1-10（D11-D14）：工作区审批流 */
  | 'tool.approval_required' | 'tool.approval_resolved'
  /** M1-3：工具结果预览（事件流） */
  | 'tool.result_preview'
  /** M1-11（D18）：记忆整理 */
  | 'memory.distilled';

export interface CoralEvent {
  eventId: string;
  type: CoralEventType;
  taskId?: string;
  agentId?: string;
  skillName?: string;
  payload: Record<string, any>;
  timestamp: string;
}

export interface PlatformConfig {
  port: number;
  host: string;
  /** M0-6：CORS 白名单（默认 Vite dev 源；可用 CORS_ALLOWED_ORIGINS 扩展） */
  corsAllowedOrigins: string[];
  databasePath: string;
  /** DATABASE_PATH 是不是显式给的（环境变量或 .env 里写了）；否 = 按项目根（或当前目录）下的默认位置 */
  databasePathExplicit: boolean;
  /** 运行中用户补充的正文要不要落进事件（默认要）；关掉后只记字数——没送达的补充丢了就找不回来 */
  persistUserInput: boolean;
  llmBaseUrl: string;
  llmApiKey: string;
  llmModel: string;
  llmProfileName: string;
  /** M0-4：LLM 传输层重试（网络/429/5xx），不含首次尝试 */
  llmMaxRetries: number;
  llmRetryBaseDelayMs: number;
  /** 单次 LLM 调用输出上限（默认 8192 — 过小会把长脚本写截断） */
  llmMaxOutputTokens: number;
  /** M0-5：显式演示模式（--demo 启动参数或 CORAL_DEMO_MODE=1），LLM 返回带标记的模拟数据 */
  demoMode: boolean;
  /** M1-2（D13）：shell_run 工具开关 — 默认关闭，SHELL_TOOL_ENABLED=true 显式开启 */
  shellToolEnabled: boolean;
  /** M3-2 终审：stdio transport 闸门（command=本机执行权限） */
  mcpStdioEnabled: boolean;
  /** M1-5：Free 模式 run 预算默认值（请求级可覆盖，硬上限见 run-engine） */
  runMaxSteps: number;
  runMaxTokens: number;
  /** M1-11（D18）：记忆目录与「会话结束记忆整理」开关（demo 模式始终跳过整理） */
  memoryDir: string;
  memoryDistillEnabled: boolean;
  skillsDir: string;
  scenarioPacksDir: string;
  skillWatcherDebounceMs: number;
  skillDefaultTimeoutMs: number;
  sandboxMode: 'process' | 'docker';
  sandboxTimeoutMs: number;
  sandboxMemoryLimitMb: number;
  sandboxNetworkEnabled: boolean;
  /** file_read 读 Excel / CSV 时每次默认给多少行、多少列（FILE_READ_MAX_ROWS / FILE_READ_MAX_COLS；模型每次调用还能用参数再调） */
  fileReadMaxRows: number;
  fileReadMaxCols: number;
  maxConcurrentTasks: number;
  maxConcurrentAgentsPerTask: number;
  agentDefaultTimeoutMs: number;
  agentMaxRetries: number;
  humanGateTimeoutMs: number;
  humanGateAutoReject: boolean;
}

export interface LLMConfigProfile {
  profileId: string;
  name: string;
  /** M1-1（D9）：接入协议 — openai 兼容端点 或 anthropic 原生 */
  provider: 'openai-compat' | 'anthropic';
  baseUrl: string;
  apiKey: string;
  model: string;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
  /**
   * 该端点自带的 CA 证书（PEM；可选）——自签 / 私有证书的模型服务用。信任这张证书，主机名校验照常。
   * 证书是公开材料，不随 apiKey 脱敏。
   */
  caCert?: string | null;
  /**
   * 随每次请求带上的额外请求体字段（可选；OpenAI 兼容端点的思考档位 / 思考预算等顶层参数）。
   * 模型 / 消息 / 工具 / 流式开关这些由运行时管理的字段不能在这里覆盖。
   */
  extraBody?: Record<string, unknown> | null;
  /**
   * 单价（可选）——填了才估算任务费用；省略 / null = 没填：任务照常跑，费用标"未设单价"（2026-12-23）
   */
  pricing?: TokenPricing | null;
}

/** 模型单价：美元 / 百万 token。cachedInput 省略 = 缓存命中的那部分输入按输入价算 */
export interface TokenPricing {
  input: number;
  cachedInput?: number;
  output: number;
}

// ─── v1.1.0 新增 ───────────────────────────────────────

/** 进度事件 payload（与脚本 [CORAL_PROGRESS] 协议对应）*/
export interface SkillProgressPayload {
  taskId: string;
  agentId: string;
  skillName: string;
  phase: string;
  step?: number;
  total?: number;
  percent?: number;
  message: string;
  detail?: Record<string, any>;
}

/** 日志事件 payload */
export interface SkillLogPayload {
  taskId: string;
  agentId: string;
  skillName: string;
  level: 'info' | 'warn' | 'error' | 'debug';
  message: string;
  source: 'stdout' | 'stderr' | 'llm_stream';
}

/** 产物事件 payload */
export interface SkillArtifactPayload {
  taskId: string;
  agentId: string;
  skillName: string;
  artifact: {
    type: 'markdown' | 'csv' | 'json' | 'file' | 'text';
    name: string;
    path?: string;
    sizeBytes?: number;
    preview?: string;
  };
}

/** Skill Builder 会话 */
export interface SkillBuilderSession {
  sessionId: string;
  userId: string;
  status: 'collecting' | 'previewing' | 'committed' | 'cancelled';
  conversation: Array<{
    role: 'user' | 'assistant';
    content: string;
    timestamp: string;
  }>;
  draft: Partial<ParsedSkillManifest> & {
    promptContent?: string;
    referenceContent?: string;
    scriptContent?: string;
  };
  draftFilledFields: string[];
  pendingFields: string[];
  createdAt: string;
  updatedAt: string;
  committedSkillName?: string;
  testResult?: {
    success: boolean;
    durationMs: number;
    output?: any;
    error?: string;
  };
}

/** 公司业务画像（FR-G）*/
export interface UserProfile {
  version: number;
  name: string;
  role: string;
  interests: string[];
  expertise: string[];
  workStyle: {
    outputFormat: string;
    language: string;
    detailLevel: string;
    tone: string;
  };
  preferences: {
    likeKeywords: string[];
    avoidKeywords: string[];
    preferredTools: string[];
  };
  background: string;
  goals: string[];
  updatedAt: string;
}

/** @deprecated 使用 UserProfile 代替（开源个人定位） */
export interface CompanyProfile {
  version: number;
  companyName: string;
  industries: string[];
  coreBusinesses: string[];
  focusKeywords: string[];
  excludeKeywords: string[];
  policyTypes: {
    keep: string[];
    exclude: string[];
  };
  description: string;
  updatedAt: string;
}

/** information-filter 用：归一化条目（FR-H）*/
export interface FilterableItem {
  index: number;
  title: string;
  date?: string;
  source?: string;
  url?: string;
  excerpt: string;
  raw?: any;
}
