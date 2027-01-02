/**
 * M1-2：Tool 统一抽象 — Skill / MCP / 内置工具三源同构（V2_PLAN §4.1）。
 *
 * agent loop（M1-3）只面向 Tool 接口与 ToolRegistry，不感知工具来源；
 * 权限位 permission 决定执行前是否需要人工审批（审批流程 M1-10/M2-4 接管）。
 */

export type ToolSource = 'skill' | 'mcp' | 'builtin';

/** auto = 直接执行；approval = 需人工审批（D12/D13 的执行档位在工具级落点） */
export type ToolPermission = 'auto' | 'approval';

/** 工具名规范（同时满足 openai function name 与主流 chat API tool name 约束） */
export const TOOL_NAME_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;

/**
 * 效果声明（能力审计）：工具作者声明"这个工具会对外界做什么"。
 * 审批档位由效果组合推导（derivePermission）— 声明只能让审批更严，不能更松（fail-closed）。
 * 未声明任何效果 = 只读无副作用（最宽松档），因此写类工具必须显式声明。
 */
export interface ToolEffects {
  /** 在用户文件系统（工作区/宿主机）上产生写入/修改/删除；写运行时自身数据目录（记忆/会话状态）不算 */
  writesFilesystem?: boolean;
  /** 启动子进程 / 执行系统命令 */
  launchesProcess?: boolean;
  /** 访问外部网络 */
  accessesNetwork?: boolean;
  /** 执行来源不可控的代码（脚本/公式/模板求值） */
  executesForeignCode?: boolean;
  /** 幂等：同样的输入重复执行结果一致（重试安全） */
  idempotent?: boolean;
  /**
   * 执行模型写的代码，但已在受限解释器内隔离（文件/进程/网络动作被运行时拦截）。
   * 属于计算类效果 — 不触发审批；声明出来是为了可审计（"哪些工具会跑模型代码"一眼可查）。
   * 与 executesForeignCode 的区别：后者是未隔离的外部代码，恒审批。
   */
  runsSandboxedCode?: boolean;
  /** 把来源不可控的外部内容（网页、搜索结果）带回模型上下文——记忆写入据此给"读过外部内容却没交代来源"的新记忆标外部来源 */
  fetchesExternalContent?: boolean;
}

/**
 * 效果组合 → 审批档位下限。
 * 进程/外部代码恒审批；写文件恒审批（工作区 auto 档的提升是运行时策略，不改下限）。
 */
export function derivePermission(effects?: ToolEffects): ToolPermission {
  if (!effects) return 'auto';
  if (effects.launchesProcess || effects.executesForeignCode || effects.writesFilesystem) return 'approval';
  return 'auto';
}

export interface Tool {
  name: string;
  /** 直接进入 function calling 的描述（裁剪到 1024 字符，保护上下文） */
  description: string;
  /** JSON Schema（openai parameters ↔ 主流 chat API 的 input_schema） */
  inputSchema: Record<string, any>;
  source: ToolSource;
  /** 仅控制本轮发送给模型的参数定义，不作为授权依据。 */
  showDefinition?: () => boolean;
  permission: ToolPermission;
  /** 效果声明：未声明视为只读无副作用；与 permission 冲突时取更严者（注册期强制） */
  effects?: ToolEffects;
  /**
   * 每次调用都必须人工确认：含义等同于"用户亲自签字"的工具（如把一条记忆标成"用户已确认"）。
   * 不受工作区 auto 档提升的影响，也不吃"本会话总是允许"的审批记忆规则；
   * 没绑定工作区时仍走审批通道（其它审批工具在无工作区时维持安全默认拒绝）；
   * 现场没有人（无人值守 / 评测会话）时按未获批准即时落定。注册期强制 permission = approval。
   */
  alwaysConfirm?: boolean;
  /**
   * 追溯信息（可选）：随每次调用的 tool.call_* 事件记录"这一下用的到底是哪一版"。
   * 技能工具用它报出名字、版本号和内容哈希——调用当时现取，技能热重载之后跟着变。
   */
  traceInfo?: () => Record<string, unknown>;
  /** 并发安全：可与其他安全工具并行执行（默认 false = 保守串行）。供调度与审计使用 */
  isConcurrencySafe?: boolean;
  /** 结果预算（字符）：超出后完整结果转存证据记录，上下文只留摘要（默认见 kernel/evidence） */
  maxResultSizeChars?: number;
  invoke(input: unknown, ctx: ToolContext): Promise<ToolResult>;
}

/**
 * 每次调用的执行上下文（由 M1-3 run-engine 构造）：
 *  · signal — 真取消贯穿（M0-2 语义延伸到工具层）
 *  · workspaceDir — fs 类工具的根边界（未绑定工作区时 fs 工具返回 NO_WORKSPACE）
 *  · emit — 工具层事件出口（M1-3 映射为 tool.call_* 事件入库）
 */
export interface ToolContext {
  runId: string;
  agentId: string;
  signal: AbortSignal;
  workspaceDir?: string;
  emit(ev: { type: string; payload?: Record<string, any> }): void;
  /**
   * 运行级草稿本（同一个 agent loop 的所有工具调用共用；子代理各有一份）。
   * 工具自己决定放什么 — 目前只有抓取网络状态（fetch-health.ts）在用。
   */
  runState?: Map<string, unknown>;
  /**
   * 工具侧部分存档：结果超出内联预算时，由工具把"完整内容"存为证据记录并拿到 ID，
   * 返回给模型的是开头 + evidenceId。未注入（没有证据层 / 单测）时为 undefined，工具应自行截断。
   */
  saveEvidence?(content: string): string | null;
  /**
   * 当前模型配置开了"支持图片"吗（没实现 / 没开 = false）。读到图片的工具据此决定要不要把图片本身附给模型；
   * 没开就只在结果里说明怎么看图，不白读几十 MB。
   */
  modelSupportsImages?: boolean;
}

/** 工具结果里附给模型的图片（不进上下文文本：由循环存进证据库、发送前再补成 data URL） */
export interface ToolImage {
  name: string;
  mimeType: string;
  dataBase64: string;
}

export interface ToolResult<T = unknown> {
  ok: boolean;
  data?: T;
  /**
   * 展示层摘要（人话）：工具结果的双通道分离 — data 进模型上下文，
   * display 只进 UI 事件流（tool.result_preview）。未提供时 UI 回退到 data 的 JSON 预览。
   */
  display?: string;
  error?: {
    /** 机读的错误码：全部登记在 types/error-codes.ts（A10），新的码先登记再用 */
    code: string;
    message: string;
    retryable: boolean;
  };
  costUsd?: number;
  tokensUsed?: number;
  /** 附给模型的图片（可选）：data 里不要放图片数据，放这里 */
  images?: ToolImage[];
}

export function toolOk<T>(data: T, display?: string): ToolResult<T> {
  return display ? { ok: true, data, display } : { ok: true, data };
}

export function toolError(code: string, message: string, retryable = false): ToolResult<never> {
  return { ok: false, error: { code, message, retryable } };
}

/** 构造最小可用 ToolContext（测试/默认场景） */
export function makeToolContext(over: Partial<ToolContext> = {}): ToolContext {
  return {
    runId: over.runId ?? 'run-test',
    agentId: over.agentId ?? 'agent-test',
    signal: over.signal ?? new AbortController().signal,
    workspaceDir: over.workspaceDir,
    emit: over.emit ?? (() => {}),
    ...(over.runState ? { runState: over.runState } : {}),
    ...(over.saveEvidence ? { saveEvidence: over.saveEvidence } : {}),
    ...(over.modelSupportsImages !== undefined ? { modelSupportsImages: over.modelSupportsImages } : {}),
  };
}
