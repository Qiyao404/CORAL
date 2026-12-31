import { useState } from 'react';
import { MessageSquarePlus, X } from 'lucide-react';
import { useI18n } from '../i18n';
import {
  MAX_LINE_COMMENT_CHARS, MAX_LINE_COMMENTS, commentKey, commentable, composeLineFeedback, parseDiffRows, type DiffRow, type LineComment, type LineSide,
} from './diff-comments';

/**
 * 带行级意见的改动预览（2026-12-25）：审批卡上的 diff，每个改动行可以留一句意见。
 * 对话页的审批卡和审批中心共用。意见怎么发给模型由调用方决定（拒绝时 mergeReason 合成一条带行号的说明）。
 * 只有一行一行都算得出文件行号的 diff 才能留意见（降级显示的那种没有行号，没法说"第几行"）。
 */
export function DiffWithComments({ diff, comments, onChange, compact = false, maxHeight = 'max-h-64' }: {
  diff: string;
  comments: LineComment[];
  onChange: (next: LineComment[]) => void;
  maxHeight?: string;
  compact?: boolean;
}) {
  const { t } = useI18n();
  /** 正在写意见的那一行（意见键）；没在写 = null */
  const [editing, setEditing] = useState<string | null>(null);
  const rows = parseDiffRows(diff);
  const [raw, setRaw] = useState(false);
  const changes = compact ? rows.filter((row, i) => commentable(row) && (i === 0 || !commentable(rows[i - 1]))).length : 0;
  const brief = changes > 0 && !raw;
  const byKey = new Map(comments.map(c => [commentKey(c), c.text]));
  const limitReached = comments.length >= MAX_LINE_COMMENTS;

  const keyOf = (row: DiffRow): string | null => (commentable(row)
    ? commentKey({ side: row.kind === 'add' ? 'add' : 'del', line: row.newLine ?? row.oldLine! })
    : null);
  const setNote = (row: DiffRow, text: string) => {
    const side: LineSide = row.kind === 'add' ? 'add' : 'del';
    const line = row.newLine ?? row.oldLine!;
    const key = commentKey({ side, line });
    const rest = comments.filter(c => commentKey(c) !== key);
    onChange(text.trim() ? [...rest, { side, line, text }] : rest);
  };

  return (
    <div data-testid="diff-with-comments">
      {changes > 0 && <div className="review-summary">
        <strong>{t('chat.reviewCount', { n: changes })}</strong>
        <button type="button" aria-pressed={raw} onClick={() => setRaw(!raw)}>{t(raw ? 'chat.readDiff' : 'chat.rawDiff')}</button>
      </div>}
      <pre className={`bg-bg-panel/60 rounded-lg p-3 text-[11px] font-mono overflow-auto ${maxHeight} whitespace-pre-wrap break-all border border-glass-border`}>
        {rows.map((row, i) => {
          if (brief && (row.kind === 'meta' || !row.raw.trim())) return null;
          const key = keyOf(row);
          const heading = brief && row.kind === 'context' && /^ #{1,6} /.test(row.raw);
          const note = key ? byKey.get(key) : undefined;
          return (
            <div key={i} className="group/diff">
              <div data-change={brief ? (heading ? 'heading' : row.kind) : undefined} className={
                row.kind === 'add' ? 'flex text-status-success bg-status-success/5' :
                row.kind === 'del' ? 'flex text-status-danger bg-status-danger/5' : 'text-fg-secondary'
              }>
                {brief && key && <span aria-hidden="true">{row.kind === 'add' ? '+' : '−'}</span>}
                <span className="flex-1 min-w-0">{heading ? row.raw.replace(/^ #{1,6} /, '') : (brief ? row.raw.slice(1) : row.raw) || ' '}</span>
                {key && (
                  <button
                    type="button"
                    data-testid={`diff-comment-add-${key}`}
                    title={t('lineComment.add')}
                    disabled={limitReached && note === undefined}
                    onClick={() => setEditing(editing === key ? null : key)}
                    className="shrink-0 self-start mx-1 opacity-0 group-hover/diff:opacity-100 focus-visible:opacity-100 text-fg-muted hover:text-brand cursor-pointer disabled:cursor-not-allowed"
                  >
                    <MessageSquarePlus className="w-3 h-3" />
                  </button>
                )}
              </div>
              {key && (editing === key || note !== undefined) && (
                <div className="pl-4 pr-2 pb-1.5 flex items-start gap-1.5 font-sans" data-testid={`diff-comment-box-${key}`}>
                  <textarea
                    data-testid={`diff-comment-input-${key}`}
                    value={note ?? ''}
                    maxLength={MAX_LINE_COMMENT_CHARS}
                    placeholder={t('lineComment.placeholder', { n: MAX_LINE_COMMENT_CHARS })}
                    onChange={e => setNote(row, e.target.value)}
                    className="flex-1 min-w-0 bg-bg-raise border border-glass-border rounded-lg px-2 py-1 text-[11px] text-fg-primary outline-none focus:border-brand/40 resize-none"
                    rows={2}
                  />
                  <span className="text-[10px] text-fg-disabled shrink-0 mt-1">{(note ?? '').length}/{MAX_LINE_COMMENT_CHARS}</span>
                  {note !== undefined && (
                    <button
                      type="button"
                      data-testid={`diff-comment-remove-${key}`}
                      title={t('lineComment.remove')}
                      onClick={() => { setNote(row, ''); setEditing(null); }}
                      className="shrink-0 mt-0.5 text-fg-muted hover:text-status-danger cursor-pointer"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </pre>
      <p className="text-[10px] text-fg-muted mt-1" data-testid="diff-comment-summary">
        {comments.length > 0
          ? t('lineComment.summary', { n: comments.length })
          : limitReached ? t('lineComment.limit', { n: MAX_LINE_COMMENTS }) : null}
      </p>
      {/* 合成后的反馈预览：让人在点"拒绝"之前看得到模型会读到什么 */}
      {comments.length > 0 && (
        <p className="text-[10px] text-fg-disabled mt-0.5 break-words" data-testid="diff-comment-preview">{composeLineFeedback(comments)}</p>
      )}
    </div>
  );
}
