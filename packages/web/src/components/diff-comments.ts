/**
 * 审批卡的行级意见（2026-12-25）：对改动里的某一行写一句意见；拒绝时和说明合成一条带行号的反馈发给模型。
 * 以前只能对整份改动写一句说明，模型得自己猜说的是哪一行。
 *
 * 服务端对拒绝说明截到 500 字（approval-reason 用例钉着的决定，不改）。所以这里自己控制总量：
 * 每条意见最多 40 字、最多给 6 行留意见（全留满约 320 字），说明框的可用长度 = 500 − 意见占的长度。
 */

export type DiffRowKind = 'meta' | 'context' | 'add' | 'del';
export interface DiffRow {
  raw: string;
  kind: DiffRowKind;
  /** 新增行 / 上下文行在新文件里的行号；别的为 null */
  newLine: number | null;
  /** 被删行 / 上下文行在旧文件里的行号；别的为 null */
  oldLine: number | null;
}

export type LineSide = 'add' | 'del';
export interface LineComment {
  side: LineSide;
  /** 文件里的行号（新增行是新文件的行号，被删行是旧文件的行号） */
  line: number;
  text: string;
}

/** 服务端对拒绝说明的上限（run.routes.ts 截到 500 字） */
export const REASON_CAP = 500;
export const MAX_LINE_COMMENT_CHARS = 40;
export const MAX_LINE_COMMENTS = 6;

const HUNK = /^@@\s+-\d+(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/;

/** 把统一 diff 拆成行，并按 @@ 头算出每一行的行号。没有 @@ 头的降级显示：行照列，行号为 null */
export function parseDiffRows(diff: string): DiffRow[] {
  const out: DiffRow[] = [];
  if (!diff) return out;
  let oldLine = 0;
  let newLine = 0;
  for (const raw of String(diff ?? '').split('\n')) {
    const hunk = HUNK.exec(raw);
    if (hunk) {
      newLine = Number(hunk[1]);
      const m = /^@@\s+-(\d+)/.exec(raw);
      oldLine = Number(m?.[1] ?? 0);
      out.push({ raw, kind: 'meta', newLine: null, oldLine: null });
      continue;
    }
    if (raw.startsWith('\\') || (!oldLine && !newLine && (raw.startsWith('+++') || raw.startsWith('---') || !/^[ +\-]/.test(raw)))) {
      out.push({ raw, kind: 'meta', newLine: null, oldLine: null });
      continue;
    }
    if (raw.startsWith('+')) {
      out.push({ raw, kind: 'add', newLine: newLine || null, oldLine: null });
      newLine && newLine++;
    } else if (raw.startsWith('-')) {
      out.push({ raw, kind: 'del', newLine: null, oldLine: oldLine || null });
      oldLine && oldLine++;
    } else {
      out.push({ raw, kind: 'context', newLine: newLine || null, oldLine: oldLine || null });
      newLine && newLine++;
      oldLine && oldLine++;
    }
  }
  return out;
}

/** 一行能不能留意见：得是改动行，而且知道它在文件里的行号 */
export function commentable(row: DiffRow): row is DiffRow & { kind: 'add' | 'del'; line: number } {
  if (row.kind === 'add') return row.newLine !== null;
  if (row.kind === 'del') return row.oldLine !== null;
  return false;
}
/** 这一行对应的意见键（新增行用新文件行号、被删行用旧文件行号） */
export const commentKey = (c: { side: LineSide; line: number }) => `${c.side}:${c.line}`;

/** 合成给模型看的逐行反馈；没有意见返回空串 */
export function composeLineFeedback(comments: LineComment[]): string {
  const clean = comments
    .map(c => ({ side: c.side, line: c.line, text: c.text.trim().slice(0, MAX_LINE_COMMENT_CHARS) }))
    .filter(c => c.text)
    .sort((a, b) => a.line - b.line || (a.side === b.side ? 0 : a.side === 'add' ? -1 : 1));
  if (clean.length === 0) return '';
  const notes = clean.map(c => `[${c.side === 'add' ? '+' : '-'}${c.line}] ${c.text}`).join('；');
  return `逐行意见（+新增行 / -被删行，数字为文件行号）：${notes}`;
}

/** 留了这些意见之后，说明框还能写多少字 */
export function reasonRoom(comments: LineComment[]): number {
  const feedback = composeLineFeedback(comments);
  if (!feedback) return REASON_CAP;
  return Math.max(0, REASON_CAP - feedback.length - 1); // 1 = 中间那个换行
}

/** 说明 + 逐行意见合成一条（总数不超过 500 字；意见一条不少，说明给意见让位） */
export function mergeReason(reason: string, comments: LineComment[]): string {
  const feedback = composeLineFeedback(comments);
  const head = String(reason ?? '').trim().slice(0, reasonRoom(comments));
  return [head, feedback].filter(Boolean).join('\n');
}
