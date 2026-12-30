/**
 * 结构化卡片的纯文本兜底（D3，2026-12-30："结构化卡片 = 普通载体 + 结构化载荷"）
 *
 * 反问卡、审批卡的载荷是结构化的（选项、diff、参数），网页端会把它渲染成卡片；
 * 但实时流（SSE）的消费者、SDK 嵌入方、以后接的聊天端未必有这套界面——拿到的就是一串 JSON。
 * 服务端在发事件时顺手生成一份"人能直接读"的 text：一句话说清在等什么、有哪些选项、怎么回。
 * 纯函数：不碰库、不碰时钟；text 只用于展示，怎么作答仍以结构化字段为准。
 */

/** 一行参数摘要：键按出现顺序，值过长的截断；最多 6 个键、总共不超过 maxChars */
export function summarizeInput(input: unknown, maxChars = 300): string {
  if (input === null || input === undefined) return '';
  if (typeof input !== 'object') return clipLine(String(input), maxChars);
  const parts: string[] = [];
  let used = 0;
  for (const [key, value] of Object.entries(input as Record<string, unknown>).slice(0, 6)) {
    const text = `${key}=${typeof value === 'string' ? value : JSON.stringify(value) ?? String(value)}`;
    const piece = clipLine(text, Math.max(0, Math.min(160, maxChars - used)));
    if (!piece) break;
    parts.push(piece);
    used += piece.length;
    if (used >= maxChars) break;
  }
  const rest = Object.keys(input as object).length - parts.length;
  if (rest > 0) parts.push(`…（还有 ${rest} 项）`);
  return parts.join('，');
}

/** 改动规模： unified diff 里以 + / - 开头的行数（不算文件头） */
export function diffScale(diff: string | null | undefined): { added: number; removed: number } | null {
  if (!diff) return null;
  let added = 0;
  let removed = 0;
  for (const line of diff.split('\n')) {
    if (line.startsWith('+') && !line.startsWith('+++')) added++;
    else if (line.startsWith('-') && !line.startsWith('---')) removed++;
  }
  return added + removed === 0 ? null : { added, removed };
}

function clipLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (max <= 0) return '';
  return flat.length <= max ? flat : flat.slice(0, Math.max(0, max - 1)) + '…';
}

/** 反问卡的纯文本："在问什么 + 有哪些选项（哪个是推荐）+ 怎么回" */
export function questionAsText(q: {
  question: string;
  options?: Array<{ label: string; description?: string; recommended?: boolean }> | null;
  allowMultiple?: boolean | null;
}): string {
  const options = q.options ?? [];
  const lines = [`【等你回答】${q.question}`];
  if (options.length > 0) {
    lines.push(options.map((o, i) => `${i + 1}. ${o.label}${o.recommended ? '（推荐）' : ''}${o.description ? ` — ${o.description}` : ''}`).join('；'));
  }
  lines.push(options.length > 0
    ? `回复编号${q.allowMultiple ? '（可多选）' : ''}或直接说你的想法。`
    : '直接回复你的想法。');
  return lines.join('\n');
}

/** 审批卡的纯文本："哪个工具、带什么参数、改动多大、在等什么" */
export function approvalAsText(a: { tool: string; input?: unknown; diff?: string | null; workspace?: string | null }): string {
  const params = summarizeInput(a.input);
  const scale = diffScale(a.diff);
  const lines = [`【等你批准】工具 ${a.tool}${params ? `：${params}` : ''}`];
  if (scale) lines.push(`改动：+${scale.added} 行 / -${scale.removed} 行${a.workspace ? `（工作区 ${a.workspace}）` : ''}`);
  lines.push('批准后才会执行；也可以拒绝并说明理由。');
  return lines.join('\n');
}
