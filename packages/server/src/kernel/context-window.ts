import type { ChatMessage } from '../providers/types.js';

/**
 * M1-3：上下文窗口管理 — 两级防护。
 *
 *  1. clipToolResults（永远开启）：单条工具结果超过上限 → 头尾保留 + 截断标记。
 *     模型不需要完整的 2MB 网页，需要的是「够用的开头 + 知道被截断」。
 *  2. compressIfNeeded（超阈值触发）：历史总量超限时，把「中段」压缩为一条摘要消息，
 *     保留首条 goal 与最近 keepRecent 条 — 摘要由注入的 LLM 回调生成（run-engine 接 llmClient）。
 */

export interface ClipOptions {
  maxToolChars: number;   // 单条工具结果上限，默认 40k 字符
}

/**
 * 单条工具结果的裁剪上限。导出供内核判定"这个结果会不会被裁"：
 * 会被裁剪的结果必须先整体存证（REG-27 — 两个阈值此前各管各的，裁掉的中段无处可取）。
 */
export const TOOL_RESULT_CLIP_CHARS = 40_000;

const DEFAULT_CLIP: ClipOptions = { maxToolChars: TOOL_RESULT_CLIP_CHARS };

/** 就地裁剪过长的工具结果（返回新数组；对 assistant/user 消息不动） */
export function clipToolResults(messages: ChatMessage[], options: Partial<ClipOptions> = {}): ChatMessage[] {
  const { maxToolChars } = { ...DEFAULT_CLIP, ...options };
  return messages.map(m => {
    if (m.role !== 'tool' || m.content.length <= maxToolChars) return m;
    const head = Math.floor(maxToolChars * 0.8);
    const tail = Math.floor(maxToolChars * 0.1);
    return {
      ...m,
      content:
        m.content.slice(0, head) +
        `\n\n[...工具结果过长，已截断（原 ${m.content.length} 字符，保留头部 ${head} + 尾部 ${tail}）${CLIP_SIGNPOST}...]` +
        m.content.slice(-tail),
    };
  });
}

export interface CompressOptions {
  /** 历史总字符数阈值（默认 240k ≈ 6 万 token 量级） */
  maxTotalChars: number;
  /** 压缩时保留最近 N 条消息（默认 12） */
  keepRecent: number;
  /** 摘要生成器（LLM 回调） */
  summarize: (transcript: string) => Promise<string>;
}

const DEFAULT_COMPRESS: CompressOptions = {
  maxTotalChars: 1_000_000,
  keepRecent: 12,
  summarize: async t => `[摘要生成器未注入] ${t.slice(0, 2000)}`,
};

// ─── 上下文用量档位（4 档预警，UI 指示器与压缩策略共用）────────────────────

export type UsageLevel = 'ok' | 'warning' | 'critical' | 'blocked';

/** <60% 正常 / <85% 警告 / <100% 危急 / ≥100% 阻塞 */
export function usageLevel(chars: number, maxChars: number): UsageLevel {
  if (maxChars <= 0) return 'ok';
  const ratio = chars / maxChars;
  if (ratio >= 1) return 'blocked';
  if (ratio >= 0.85) return 'critical';
  if (ratio >= 0.6) return 'warning';
  return 'ok';
}

// ─── 层 2.5：确定性摘要兜底（LLM 不可用/冷却中的最后防线）────────────────

/**
 * 确定性压缩：不做任何 LLM 调用，把中段消息压成"逐条首句"式骨架摘要。
 * 质量不如模型摘要，但**永远可用** — 冷却阶梯生效期间硬水位仍在涨时，
 * 保转录完整地降级，而不是放任上下文爆掉。
 */
export function deterministicCompress(
  messages: ChatMessage[],
  options: Partial<CompressOptions> = {}
): CompressResult {
  const opts = mergeOptions(options);
  const totalChars = messages.reduce((n, m) => n + m.content.length, 0);
  if (totalChars <= opts.maxTotalChars || messages.length <= opts.keepRecent + 1) {
    return { messages, compressed: false };
  }

  const first = messages[0];
  let keep = opts.keepRecent;
  while (keep < messages.length - 1 && messages[messages.length - keep].role === 'tool') {
    keep++;
  }
  const recent = messages.slice(-keep);
  const middle = messages.slice(1, messages.length - keep);

  // 逐条骨架：角色 + 首段（工具消息带工具名），严格限量
  const skeleton = middle
    .map(m => {
      const tag = m.toolName ? `${m.role}:${m.toolName}` : m.role;
      const head = m.content.replace(/\s+/g, ' ').trim().slice(0, 160);
      return `[${tag}] ${head}${m.content.length > 160 ? '…' : ''}`;
    })
    .join('\n')
    .slice(0, 6000);

  const summaryMessage: ChatMessage = {
    role: 'user',
    content:
      `[Earlier conversation skeleton — deterministic fallback compression of ${middle.length} messages]\n${skeleton}\n` +
      `${SKELETON_SIGNPOST}\n` +
      `[The original task is as follows]\n${first.content}`,
  };
  return { messages: [summaryMessage, ...recent], compressed: true, summary: skeleton };
}

/** 压缩失败冷却阶梯：连续失败第 1/2/3+ 次分别冷却 60s/300s/900s */
export const COMPACT_COOLDOWN_LADDER_MS = [60_000, 300_000, 900_000];

export function cooldownFor(failures: number, ladder: number[] = COMPACT_COOLDOWN_LADDER_MS): number {
  if (failures <= 0) return 0;
  return ladder[Math.min(failures, ladder.length) - 1];
}

// ─── 层 1：收纳旧工具结果（micro 压缩，cache-safe）────────────────────────

export interface ShelveResult {
  messages: ChatMessage[];
  /** 被收纳的工具结果条数 */
  shelved: number;
  /** 释放的字符数 */
  reclaimedChars: number;
}

export interface ShelveOptions {
  /** 保留最近 N 条工具结果原样（默认 4） */
  keepToolResults?: number;
  /** 触发水位：总量超过 maxTotalChars × ratio 才收纳（默认 0.6） */
  triggerRatio?: number;
  /** 单条收纳门槛：短于此长度的结果不动（默认 1500） */
  minChars?: number;
  /** 归档回调：收纳前把完整内容存走，返回可引用的 ID（证据记录层注入） */
  archive?: (toolName: string, content: string) => string | null;
}

/**
 * 收纳旧工具结果：超出软水位时，把较早的长大结果替换为「头部摘要 + 归档引用」占位。
 *  · 不动最近 keepToolResults 条（模型当前推理依赖）
 *  · 已是证据摘要（含 evidenceId）的不重复收纳
 *  · 只替换 content，消息结构（toolCallId 等）保持合法
 */
export function shelveOldToolResults(
  messages: ChatMessage[],
  maxTotalChars: number,
  options: ShelveOptions = {}
): ShelveResult {
  const keep = options.keepToolResults ?? 4;
  const triggerRatio = options.triggerRatio ?? 0.6;
  const minChars = options.minChars ?? 1500;
  const totalChars = messages.reduce((n, m) => n + m.content.length, 0);
  if (totalChars <= maxTotalChars * triggerRatio) {
    return { messages, shelved: 0, reclaimedChars: 0 };
  }

  // 从尾往前找最近 keep 条 tool 消息的边界索引
  let toolSeen = 0;
  let boundary = messages.length;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'tool') {
      toolSeen++;
      if (toolSeen >= keep) { boundary = i; break; }
    }
  }
  if (toolSeen < keep) {
    return { messages, shelved: 0, reclaimedChars: 0 }; // 工具结果太少，不值得动
  }

  let shelved = 0;
  let reclaimedChars = 0;
  const out = messages.slice();
  for (let i = 0; i < boundary; i++) {
    const m = out[i];
    if (m.role !== 'tool' || m.content.length < minChars) continue;
    if (m.content.includes('"evidenceId"')) continue; // 已是摘要态
    const head = m.content.slice(0, 240);
    const archivedId = options.archive?.(m.toolName ?? 'unknown', m.content) ?? null;
    const stub = archivedId
      ? `[...旧工具结果已收纳（${m.toolName ?? 'tool'}，原 ${m.content.length} 字符）头摘: ${head}... ` +
        `完整内容见证据记录 ${archivedId}：引用精确数值/路径/ID 前必须 evidence_read 回查，不要凭头摘转述...]`
      : `[...旧工具结果已收纳（${m.toolName ?? 'tool'}，原 ${m.content.length} 字符）头摘: ${head}... ` +
        `原文未归档、不可恢复 — 需要精确值时请重新执行工具，不要凭头摘转述...]`;
    reclaimedChars += m.content.length - stub.length;
    out[i] = { ...m, content: stub };
    shelved++;
  }
  return { messages: out, shelved, reclaimedChars };
}

/**
 * 压缩路标（compression signpost）：所有有损压缩的产物必须自带"回查指引"。
 * 摘要写得越平滑，模型越容易误以为自己掌握了全部事实而跳过回查 —
 * 路标显式声明哪些类型的信息可能已失真、以及该用什么手段取回。
 */
export const COMPRESSION_SIGNPOST =
  '[compression signpost] Details above were folded by lossy compression. Exact numbers, file paths, IDs and raw tool outputs ' +
  'may have been altered or dropped. Before relying on any specific value for your final answer, re-derive it from the source ' +
  '(re-run the tool, or evidence_read if an evidence ID is referenced) — do not trust this summary for precise values.';

/**
 * 压缩摘要的指令与调用参数（run-engine 的摘要器与压缩评测台共用同一份——评测量的才是生产用的）。
 * 第二句是 2026-12-30 用真实模型跑评测台量出来的（scripts/bench-compress.mts --live）：
 * 一条只出现一次的事实夹在 36 步长得差不多的工具结果里，模型把"重复内容"压成一句话时把它一起丢了——
 * 四个被摘要的位置全丢，和位置、输出额度都无关（1500 / 4000 / 8000 三档都丢）。所以指令里写死：
 * 压缩的是重复本身，不是细节；只出现一次的具体值原样保留。
 */
export const COMPRESSION_SUMMARY_SYSTEM =
  'You compress an agent conversation transcript into a dense factual summary. ' +
  'Keep every specific fact, value and decision exactly as written — numbers, names, IDs, codes, dates, file paths, tool outcomes, open questions — ' +
  'even when a value appears only once inside otherwise repetitive content. ' +
  'Compress the repetition itself (many similar calls or results become one sentence), never the specifics. ' +
  'Drop only pleasantries and duplicated lines. Output plain text.';
export const COMPRESSION_SUMMARY_OPTIONS = { temperature: 0.2, maxTokens: 1500 } as const;

/** 确定性骨架的路标（信息损失更大：只保留了逐条前 160 字符） */
const SKELETON_SIGNPOST =
  '[compression signpost] This is a first-160-chars-per-message skeleton, NOT a faithful summary — most details are gone. ' +
  'Treat it only as a map of what happened; re-run tools for anything you must quote exactly.';

/** 单条截断的路标（clip：头尾保留、中段丢弃） */
const CLIP_SIGNPOST =
  '[middle truncated — if the omitted part contains values you must quote exactly, narrow the query or re-run the tool]';

export interface CompressResult {
  messages: ChatMessage[];
  compressed: boolean;
  summary?: string;
}

/** 合并选项：undefined 字段回落默认（防止展开覆盖） */
function mergeOptions(options: Partial<CompressOptions>): CompressOptions {
  return {
    maxTotalChars: options.maxTotalChars ?? DEFAULT_COMPRESS.maxTotalChars,
    keepRecent: options.keepRecent ?? DEFAULT_COMPRESS.keepRecent,
    summarize: options.summarize ?? DEFAULT_COMPRESS.summarize,
  };
}

/**
 * 超限压缩：总量 ≤ 阈值原样返回；超限时把 [首条, 中段...] 压缩为
 * 「会话摘要」消息 + 最近 keepRecent 条。首条 goal 永远保留（agent 不能忘记任务）。
 */
export async function compressIfNeeded(
  messages: ChatMessage[],
  options: Partial<CompressOptions> = {}
): Promise<CompressResult> {
  const opts = mergeOptions(options);
  const totalChars = messages.reduce((n, m) => n + m.content.length, 0);
  if (totalChars <= opts.maxTotalChars || messages.length <= opts.keepRecent + 1) {
    return { messages, compressed: false };
  }

  const first = messages[0];
  // 审查 P1：切片边界不得落在工具调用组内部（assistant(toolCalls) 与其 tool 结果
  // 必须同侧）— 否则 recent 以孤儿 tool 消息开头，下次请求两家 API 都会 400
  let keep = opts.keepRecent;
  while (keep < messages.length - 1 && messages[messages.length - keep].role === 'tool') {
    keep++; // recent 起点是 tool → 把前面的 assistant(toolCalls) 一并纳入
  }
  const recent = messages.slice(-keep);
  const middle = messages.slice(1, messages.length - keep);

  const transcript = middle
    .map(m => `[${m.role}${m.toolName ? `:${m.toolName}` : ''}] ${clipForTranscript(m.content)}`)
    .join('\n');
  const summary = await opts.summarize(transcript);

  const summaryMessage: ChatMessage = {
    role: 'user',
    content:
      `[Earlier conversation summary — after compression of ${middle.length} messages]\n${summary}\n` +
      `${COMPRESSION_SIGNPOST}\n` +
      `[The original task is as follows]\n${first.content}`,
  };

  return { messages: [summaryMessage, ...recent], compressed: true, summary };
}

function clipForTranscript(text: string, max = 4000): string {
  return text.length <= max ? text : text.slice(0, max) + '…[truncated]';
}

/**
 * 交接说明（B9，带预算的交接要点）：同一任务中途换模型时，给新模型的一份要点——不是把历史再抄一遍，
 * 而是在预算内按优先级把"最不能丢的"挑出来：最近的用户要求 → 计划 / 清单的最新状态 → 最后一条发言。
 * 预算按字符计（maxChars）；每一块各有上限，按优先级依次分配，总量不超过预算。纯函数：不碰库、不碰时钟。
 */
export function buildHandoffDigest(
  messages: ChatMessage[],
  opts: { maxChars: number },
): { text: string; chars: number; parts: string[] } {
  const budget = Math.max(0, Math.floor(opts.maxChars));
  const clip = (s: string, max: number) => (s.length <= max ? s : s.slice(0, Math.max(0, max)) + '…[truncated]');
  const isSystemNote = (m: ChatMessage) => m.role === 'user' && /^\s*\[(system|system note)\]/i.test(m.content ?? '');

  // 优先级从高到低：最近的用户要求（跳过平台的系统注记，新的在后）→ 清单的最新状态（最后一次 todo_write 的结果）→ 最后一条有正文的发言
  const reversed = [...messages].reverse();
  const sections: Array<{ title: string; cap: number; body: string }> = [
    { title: 'Latest user instructions', cap: 1_600, body: reversed.filter(m => m.role === 'user' && !isSystemNote(m)).slice(0, 2).reverse().map(m => `- ${clip(m.content ?? '', 800)}`).join('\n') },
    { title: 'Plan / todo state (latest todo_write result)', cap: 1_200, body: reversed.find(m => m.role === 'tool' && m.toolName === 'todo_write')?.content ?? '' },
    { title: 'Last assistant message', cap: 800, body: reversed.find(m => m.role === 'assistant' && (m.content ?? '').trim())?.content ?? '' },
  ];

  const header = `[system] Handoff digest — the model for this task was switched mid-run. The essentials so far (within ${budget} chars; the full history above remains available):\n`;
  let text = header;
  let remaining = budget - header.length;
  const parts: string[] = [];
  // 一块至少分到这么多字符才值得放：预算小时宁可把位置全让给优先级高的，也不给每块都切一小片
  const MIN_ROOM = 80;
  for (const s of sections) {
    if (!s.body.trim() || remaining <= 0) continue;
    const head = `\n## ${s.title}\n`;
    const room = Math.min(s.cap, remaining - head.length - 1);
    if (room < MIN_ROOM) continue;
    const body = clip(s.body.trim(), room);
    text += head + body + '\n';
    remaining -= head.length + body.length + 1;
    parts.push(s.title);
  }
  text += '\nContinue the task from here; do not redo work that is already done.';
  if (text.length > budget) text = text.slice(0, budget);
  return { text, chars: text.length, parts };
}
