/**
 * 机读的错误 / 拒绝码（A10，2026-12-30）。
 *
 * 工具结果、接口响应里的 `code` 一直是各处各写的字符串字面量——形状统一了，码本身却散在几十个文件里，
 * 消费方（网页端、SDK、嵌入方）要判断"是哪一类"只能自己硬编码一份。这里给全部码一个唯一的出处：
 *  · 新增一种码：先在这里登记（带默认"能不能重试"和一句话说明），再去用——围栏测试盯着两头的同步；
 *  · 消费方：`ERROR_CODE_META[code]?.retryable` 决定要不要自动重试，不必再抄一份集合。
 * 说明只写"是什么"，不写内部路径；对外不泄露"某个私有对象存不存在"（例如找不到时一律 NOT_FOUND 类）。
 */

export type ErrorCodeArea = 'input' | 'permission' | 'resource' | 'network' | 'limit' | 'cancelled' | 'conflict' | 'internal';

export interface ErrorCodeMeta {
  area: ErrorCodeArea;
  /** 默认能不能重试（具体的调用结果以它自己带的 retryable 为准） */
  retryable: boolean;
  about: string;
}

const M = (area: ErrorCodeArea, retryable: boolean, about: string): ErrorCodeMeta => ({ area, retryable, about });

/** 全部错误 / 拒绝码。键就是码本身；围栏测试要求它与源码里的字面量一一对应 */
export const ERROR_CODES = {
  // ── 输入不对 ──
  BAD_INPUT: M('input', false, '入参缺失或类型不对'),
  FACTS_REQUIRED: M('input', true, '回答缺事实依据，被事实门拦下，要求补证据后重答'),
  BAD_ACTION: M('input', false, '触发器的动作不合法'),
  BAD_NAME: M('input', false, '名字不合法'),
  BAD_PROTOCOL: M('input', false, '技能协议文件不合法'),
  BAD_URL: M('input', false, '地址不合法'),
  BAD_TOOLS: M('input', false, '点名的工具不在可用集合里'),
  DRAFT_INVALID: M('input', false, '草稿没过校验'),
  EVIDENCE_NOT_JSON: M('input', false, '证据记录不是 JSON'),
  MATCH_AMBIGUOUS: M('input', false, '要替换的片段出现了多次，没说替换哪个'),
  PARAM_ADDED: M('input', false, '新版本多了参数'),
  PARAM_REMOVED: M('input', false, '新版本少了参数'),
  PARAM_NOT_READ_BY_SCRIPT: M('input', false, '声明的参数脚本里没用到'),
  EFFECT_ADDED: M('input', false, '新版本多了效果声明'),
  EFFECT_REMOVED: M('input', false, '新版本少了效果声明'),
  SKILL_EFFECTS_DROPPED: M('input', false, '新版本去掉了原有的效果声明'),
  SKILL_NAME_INVALID: M('input', false, '技能名不合法'),
  SKILL_EXISTS: M('input', false, '技能已存在'),
  SCRIPT_ENTRY_CHANGED: M('input', false, '脚本入口文件变了'),
  SCRIPT_MISSING: M('input', false, '协议里声明的脚本不存在'),
  DESCRIPTION_TOO_LONG: M('input', false, '描述超出长度上限'),
  BODY_IS_THE_INSTRUCTION: M('input', false, '请求正文本身就是要执行的指令'),
  PRESET_NOT_FOUND: M('input', false, '点名的子代理预设不存在'),
  BUILTIN_GUARD: M('permission', false, '内置技能受保护，不能改 / 删'),

  // ── 没权限 / 被守卫拦下 ──
  APPROVAL_DENIED: M('permission', false, '人工审批没通过'),
  HOOK_DENIED: M('permission', false, '外部守卫拒绝了这次动作'),
  HOOK_FAILED_CLOSED: M('permission', false, '守卫自己出错，按"拒绝"处理'),
  HOOK_ASK_NO_CHANNEL: M('permission', false, '守卫想向人提问，但当前没有提问通道'),
  HOOK_SIGNATURE_INVALID: M('permission', false, 'web 钩子的验签没过'),
  PATH_ESCAPE: M('permission', false, '路径越出了允许的范围'),
  PATH_TRAVERSAL: M('permission', false, '路径里带了越级的片段'),
  SYMLINK_ESCAPE: M('permission', false, '符号链接指向了允许范围之外'),
  PRIVATE_ADDRESS_BLOCKED: M('permission', false, '出站目的地是本机 / 内网地址'),
  SELF_REQUEST_BLOCKED: M('permission', false, '运行时自己发出的写请求，被拒'),
  MEMORY_AUTOMATION_BLOCKED: M('permission', false, '评测 / 自动化会话不写长期记忆'),
  MEMORY_REJECTED: M('permission', false, '记忆写入被拒（评审没过，或读了外部内容没交代来源）'),
  SANDBOX_REQUIRED: M('permission', false, '这类操作必须在沙箱里做，而当前没有沙箱'),
  NO_WORKSPACE: M('permission', false, '没有绑定工作区，这类工具不可用'),

  // ── 找不到 ──
  NOT_FOUND: M('resource', false, '对象不存在'),
  FILE_NOT_FOUND: M('resource', false, '文件不存在'),
  FILE_TOO_LARGE: M('limit', false, '文件超过这类操作的大小上限'),
  EVIDENCE_NOT_FOUND: M('resource', false, '证据记录不存在'),
  EVIDENCE_PATH_NOT_FOUND: M('resource', false, '证据对应的文件路径不存在'),
  NOT_A_DIRECTORY: M('resource', false, '路径不是目录'),
  TOOL_NOT_FOUND: M('resource', false, '工具不存在'),
  TEAMMATE_NOT_FOUND: M('resource', false, '队友不存在'),
  MATCH_NOT_FOUND: M('resource', false, '要替换的片段没找到'),
  UPSTREAM_EMPTY: M('resource', false, '上游返回了空内容'),
  VERSION_UNCHANGED: M('conflict', false, '内容没变，不产生新版本'),
  NEW_SKILL: M('conflict', false, '这是新技能，没有旧版本'),
  MEMORY_EXISTS: M('conflict', false, '记忆文件已存在'),

  // ── 网络 ──
  HTTP_FAILED: M('network', true, '请求失败（状态码不是成功）'),
  HTTP_TIMEOUT: M('network', true, '请求超时'),
  TIMEOUT: M('network', true, '操作超时'),
  NETWORK_DOWN: M('network', true, '网络不可用'),
  SHELL_TIMEOUT: M('network', true, '命令执行超时'),
  SCRIPT_TIMEOUT: M('network', true, '脚本执行超时'),
  PLANNING_TIMEOUT: M('network', true, '规划超时'),
  MCP_CALL_FAILED: M('network', true, '外部工具服务调用失败'),

  // ── 额度 / 上限 ──
  SPAWN_LIMIT: M('limit', false, '派生额度用完'),
  TEAM_BUDGET_EXCEEDED: M('limit', false, '整队 token 预算用完'),
  TEAM_CIRCUIT_BROKEN: M('limit', false, '同一目标连败到上限，熔断'),
  RUN_STALLED: M('limit', false, '原地打转，运行时停止了这次调用'),
  PYTHON_UNAVAILABLE: M('resource', false, '本机没有可用的脚本解释器'),
  OFFICE_ERROR: M('internal', false, '文档处理失败'),
  OFFICE_SCRIPT_ERROR: M('internal', false, '文档处理脚本报错'),
  SHELL_SPAWN_FAILED: M('internal', true, '命令没能启动'),
  TOOL_CRASHED: M('internal', true, '工具自己抛了异常'),
  SUBAGENT_FAILED: M('internal', false, '子代理执行失败'),
  TEAM_NAME_REJECTED: M('input', false, '队友名字不合法或已被占用'),
  TEAM_RECIPIENT_FINISHED: M('conflict', false, '收消息的队友已经收工'),
  TEAM_TASK_CREATE_FAILED: M('input', false, '任务板上建任务失败'),
  TEAM_TASK_UPDATE_FAILED: M('conflict', false, '任务板上改任务失败（多半是版本冲突）'),

  // ── 取消 / 这次没触发 ──
  CANCELLED: M('cancelled', false, '任务被取消'),
  TASK_CANCELLED: M('cancelled', false, '任务被取消'),
  TRIGGER_OVERLAP_SKIPPED: M('cancelled', false, '上一轮还在跑，这次没触发；稍后再试'),
  TRIGGER_ECHO_SUPPRESSED: M('cancelled', false, '判为回声，这次没触发'),
  ROUTE_RETIRED: M('resource', false, '这个接口已经退役；响应里带由什么取代、下一步怎么做'),
} as const satisfies Record<string, ErrorCodeMeta>;

export type ErrorCode = keyof typeof ERROR_CODES;

/** 某个码的说明；不认识的码 → undefined（消费方按"不可重试"处理） */
export const errorCodeMeta = (code: unknown): ErrorCodeMeta | undefined =>
  typeof code === 'string' && Object.hasOwn(ERROR_CODES, code) ? ERROR_CODES[code as ErrorCode] : undefined;

/** 默认可重试的码（具体调用以它自己带的 retryable 为准） */
export const RETRYABLE_ERROR_CODES: ReadonlySet<string> = new Set(
  (Object.keys(ERROR_CODES) as ErrorCode[]).filter(c => ERROR_CODES[c].retryable),
);
