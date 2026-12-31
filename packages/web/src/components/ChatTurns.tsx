import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowDown, PenLine } from 'lucide-react';
import { Button, Fold, Textarea } from './ui';
import { Markdown } from './Markdown';
import { useI18n } from '../i18n';

export function ConversationScroll({ runId, targetRunId, children }: { runId: string | null; targetRunId?: string | null; children: ReactNode }) {
  const { t } = useI18n();
  const viewport = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const seek = useRef<string | null>(null);
  const [away, setAway] = useState(false);
  const jump = () => {
    seek.current = null;
    follow.current = true;
    setAway(false);
    const el = viewport.current!;
    el.scrollTop = el.scrollHeight;
  };
  useLayoutEffect(() => {
    const el = viewport.current!;
    jump();
    seek.current = targetRunId ?? null;
    const observer = new ResizeObserver(() => {
      if (follow.current) el.scrollTop = el.scrollHeight;
    });
    observer.observe(el);
    observer.observe(el.firstElementChild!);
    return () => observer.disconnect();
  }, [runId, targetRunId]);

  // 线程可能在首屏之后才返回。只定位一次，随后的流式更新尊重读者的位置。
  useLayoutEffect(() => {
    if (!seek.current) return;
    const el = viewport.current!;
    const turn = Array.from(el.querySelectorAll<HTMLElement>('[data-turn]')).find(t => t.dataset.turn === seek.current);
    if (!turn) return;
    seek.current = null;
    follow.current = false;
    el.scrollTop += turn.getBoundingClientRect().top - el.getBoundingClientRect().top - 20;
    setAway(el.scrollHeight - el.clientHeight - el.scrollTop > 24);
  });
  return (
    <div className="relative flex-1 min-h-0">
      {/* relative：让滚动区自己成为定位参照。回复里的绝对定位元素（如读屏文字）才会被它裁剪，
          否则会把外层主区域撑出整段对话高度的可滚动空白，滚轮落在不滚动的区域就带动整页 */}
      <div ref={viewport} className="chat-scroll relative h-full overflow-y-auto" onScroll={e => {
        const el = e.currentTarget;
        follow.current = el.scrollHeight - el.clientHeight - el.scrollTop <= 24;
        setAway(!follow.current);
      }}>
        <div className="chat-column py-6 space-y-4">{children}</div>
      </div>
      {away && <button onClick={jump} className="absolute bottom-3 left-1/2 -translate-x-1/2 flex items-center gap-1 px-3 py-2 rounded-full bg-bg-elev shadow-glass-strong text-xs cursor-pointer">
        <ArrowDown className="w-3.5 h-3.5" />{t('chat.latest')}
      </button>}
    </div>
  );
}

export function PromptBubble({ goal, save }: { goal: string; save?: (value: string) => Promise<void> }) {
  const { t } = useI18n();
  const [draft, setDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  if (draft !== null && save) return (
    <div className="ml-auto max-w-3xl space-y-2">
      <Textarea autoFocus aria-label={t('chat.editPrompt')} value={draft} rows={5}
        disabled={busy} onChange={e => setDraft(e.target.value)} onKeyDown={e => {
          if (e.key === 'Escape' && !busy) setDraft(null);
        }} />
      <p className="text-xs text-fg-muted">{t('chat.editHint')}</p>
      <div className="flex gap-2 justify-end">
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => setDraft(null)}>{t('chat.cancel')}</Button>
        <Button size="sm" disabled={busy || !draft.trim() || draft.trim() === goal.trim()} onClick={async () => {
          setBusy(true);
          try { await save(draft.trim()); setDraft(null); }
          catch (err: any) { alert(t('chat.createRunFailed', { message: err.message })); }
          finally { setBusy(false); }
        }}>{t('chat.applyEdit')}</Button>
      </div>
    </div>
  );
  return (
    <div className="flex flex-col items-end gap-1">
      <div className="max-w-[80%] bg-bg-raise text-fg-primary rounded-3xl px-5 py-3 text-sm whitespace-pre-wrap break-words">{goal}</div>
      {save && <button className="flex items-center gap-1 text-xs text-fg-muted hover:text-brand cursor-pointer py-1 px-2"
        title={t('chat.editPrompt')} onClick={() => setDraft(goal)}>
        <PenLine className="w-3.5 h-3.5" />{t('chat.editPrompt')}
      </button>}
    </div>
  );
}

export function ProgressNote({ text, label, expanded = false }: { text: string; label: string; expanded?: boolean }) {
  const [open, setOpen] = useState(expanded);
  return (
    <div className="bg-bg-panel rounded-xl px-4 py-2">
      <button aria-expanded={open} className="text-xs text-fg-secondary cursor-pointer" onClick={() => setOpen(!open)}>
        {open ? '▾' : '▸'} {label}
      </button>
      <Fold open={open}><div className="pt-2"><Markdown text={text} /></div></Fold>
    </div>
  );
}
