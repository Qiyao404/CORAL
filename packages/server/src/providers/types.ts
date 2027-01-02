/**
 * M1-1：ChatProvider 统一接口 — 所有 LLM 接入的规范层。
 *
 * 上层（agent-loop / skill llm 路径 / skill-builder）只面向本文件类型，
 * 不感知 openai / anthropic 的报文差异。工具调用、usage、停止原因在两个
 * provider 间语义对齐。
 */

export type ChatRole = 'system' | 'user' | 'assistant' | 'tool';

/** 模型发起的一次工具调用（openai tool_calls ↔ anthropic tool_use 的归一） */
export interface ToolCall {
  /** 调用 id（回传工具结果时配对用） */
  id: string;
  name: string;
  input: Record<string, any>;
}

export interface ChatMessage {
  role: ChatRole;
  content: string;
  /** assistant 消息携带的工具调用请求（可多个） */
  toolCalls?: ToolCall[];
  /** role=tool：对应的调用 id */
  toolCallId?: string;
  /** role=tool：工具名（日志/展示用） */
  toolName?: string;
  /**
   * 随消息附给模型的图片（工具读到图片、且当前模型配置开了"支持图片"时才有）。
   * 消息历史和检查点里只记证据库里的引用；发给模型之前由循环把 dataUrl 补上——进模型的东西能从检查点 + 证据记录重建。
   */
  images?: ChatImageRef[];
}

/** 一次工具结果最多附几张图（扫描件按页渲染时用；再多就该分次读了） */
export const MAX_IMAGES_PER_RESULT = 6;

export interface ChatImageRef {
  /** 证据记录属于哪个 run（续接会话 / 分叉时引用的是原来那个 run 的记录） */
  runId: string;
  evidenceId: string;
  name: string;
  mimeType: string;
  bytes: number;
  /** 发给模型前补上的 data URL；没有 = 证据记录找不到了，provider 按文字占位 */
  dataUrl?: string;
}

export interface ToolDefinition {
  name: string;
  description: string;
  /** JSON Schema（openai parameters ↔ anthropic input_schema） */
  inputSchema: Record<string, any>;
}

export type StopReason =
  | 'end'        // 模型给出最终回答
  | 'tool_use'   // 模型请求调用工具（toolCalls 非空）
  | 'max_tokens' // 输出被 max_tokens 截断
  | 'other';

export interface ChatUsage {
  inputTokens: number;
  outputTokens: number;
  /** 命中提示词缓存的输入 token 数（响应未携带该字段时为 undefined — 没有数据，不代表 0） */
  cachedTokens?: number;
}

export interface ChatRequest {
  messages: ChatMessage[];
  /** 系统提示（与 messages 中的 system 角色二选一，provider 会合并） */
  system?: string;
  tools?: ToolDefinition[];
  temperature?: number;
  maxTokens?: number;
  /** 要求模型输出合法 JSON（openai: response_format; anthropic: 系统指令增强） */
  jsonMode?: boolean;
  signal?: AbortSignal;
}

export interface ChatResponse {
  content: string;
  toolCalls: ToolCall[];
  usage: ChatUsage;
  stopReason: StopReason;
  /** true = 模型把工具调用打印成了文本（如 DeepSeek DSML），已由 provider 解析转正 */
  degraded?: boolean;
}

export interface ChatProvider {
  readonly id: ProviderId;
  /** 非流式补全 — agent loop 主路径（工具调用在此返回） */
  complete(req: ChatRequest): Promise<ChatResponse>;
  /**
   * 文本流式 — skill llm_only 路径（onChunk 实时收增量；返回值含完整结果）。
   * onReasoning：推理模型的思考过程增量（可选）。思考不计入 content、不进对话历史，
   * 只用于实时展示 — 推理模型常常先思考几十秒才吐第一个字，期间界面上 otherwise 一片空白。
   */
  stream(req: ChatRequest, onChunk: (delta: string) => void, onReasoning?: (delta: string) => void): Promise<ChatResponse>;
}

export type ProviderId = 'openai-compat' | 'anthropic';

export interface ProviderConfig {
  provider: ProviderId;
  baseUrl: string;
  apiKey: string;
  model: string;
  /** D15：Anthropic prompt caching 默认开启（system+工具定义打 cache_control） */
  promptCaching?: boolean;
  /** 该端点自带的 CA 证书（PEM；可选）：OpenAI 兼容通道用它建立"信任该证书、保留主机名校验"的请求通道 */
  caCert?: string | null;
  /** 随请求带上的额外请求体字段（可选；保留字段见 RESERVED_BODY_KEYS） */
  extraBody?: Record<string, unknown> | null;
  /** 测试注入（生产不传） */
  clientOverride?: any;
}

export function normalizeProviderId(raw: string | undefined | null): ProviderId {
  return raw === 'anthropic' ? 'anthropic' : 'openai-compat';
}

export function emptyUsage(): ChatUsage {
  return { inputTokens: 0, outputTokens: 0 };
}
