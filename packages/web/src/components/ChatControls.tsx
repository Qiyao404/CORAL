import { useEffect, useRef, useState } from 'react';
import { Check, Copy, ThumbsUp, X } from 'lucide-react';
import { useMotionValueEvent, useReducedMotion, useSpring } from 'motion/react';
import { useI18n } from '../i18n';

export function PaneHandle({ preview = false }: { preview?: boolean }) {
  const { t } = useI18n();
  const [min, max, initial, direction] = preview ? [300, 1200, 460, -1] : [200, 480, 272, 1];
  const handle = useRef<HTMLDivElement>(null);
  const start = useRef({ x: 0, width: initial });
  const [width, setWidth] = useState(initial);
  const spring = useSpring(initial, { stiffness: 1200, damping: 80, mass: 1 });
  const reduced = useReducedMotion();
  useMotionValueEvent(spring, 'change', value => {
    handle.current?.parentElement?.style.setProperty('--pane-width', value + 'px');
  });
  function resize(next: number) {
    const limit = preview ? window.innerWidth * 0.94 : window.innerWidth < 1024 ? window.innerWidth * 0.88 : window.innerWidth - 640;
    const target = Math.round(Math.max(min, Math.min(max, limit, next)));
    setWidth(target);
    if (reduced) spring.jump(target);
    else spring.set(target);
  }
  return (
    <div ref={handle} role="separator" tabIndex={0} aria-orientation="vertical"
      aria-label={t(preview ? 'chat.resizePreview' : 'chat.resizeHistory')}
      aria-valuemin={min} aria-valuemax={max} aria-valuenow={width}
      className={`pane-handle ${preview ? 'left-0' : 'right-0'}`}
      onPointerDown={e => {
        e.currentTarget.setPointerCapture(e.pointerId);
        start.current = { x: e.clientX, width: e.currentTarget.parentElement!.offsetWidth };
      }}
      onPointerMove={e => {
        if (e.currentTarget.hasPointerCapture(e.pointerId)) resize(start.current.width + (e.clientX - start.current.x) * direction);
      }}
      onKeyDown={e => {
        if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
        e.preventDefault();
        resize(width + (e.key === 'ArrowRight' ? 16 : -16) * direction);
      }}
    />
  );
}

// 局域网 HTTP 页面可能没有 Clipboard API。
async function copyText(text: string) {
  if (navigator.clipboard?.writeText) return navigator.clipboard.writeText(text);
  const input = document.createElement('textarea');
  const previous = document.activeElement;
  input.value = text;
  input.style.cssText = 'position:fixed;top:0;opacity:0';
  input.readOnly = true;
  document.body.appendChild(input);
  try {
    input.select();
    if (!document.execCommand('copy')) throw new Error('copy');
  } finally {
    input.remove();
    if (previous instanceof HTMLElement) previous.focus({ preventScroll: true });
  }
}

export function ReplyActions({ runId, text }: { runId: string; text: string }) {
  const { t } = useI18n();
  const key = 'coral.like.' + runId;
  const [liked, setLiked] = useState(() => localStorage.getItem(key) === '1');
  const [status, setStatus] = useState<'copy' | 'copied' | 'copyFailed'>('copy');
  const timer = useRef<number>(undefined);
  const reduced = useReducedMotion();
  const thumb = useRef<HTMLSpanElement>(null);
  const scale = useSpring(liked ? 1.16 : 1, { stiffness: 380, damping: 18 });
  useMotionValueEvent(scale, 'change', value => {
    if (thumb.current) thumb.current.style.scale = String(value);
  });
  useEffect(() => () => window.clearTimeout(timer.current), []);
  async function copy() {
    try { await copyText(text); setStatus('copied'); }
    catch { setStatus('copyFailed'); }
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setStatus('copy'), 2500);
  }
  const Icon = status === 'copied' ? Check : status === 'copyFailed' ? X : Copy;
  const label = t('chat.' + status);
  const likeLabel = t(liked ? 'chat.unlike' : 'chat.like');
  return (
    <div className="reply-actions flex gap-1 mt-2 text-fg-muted items-center">
      <button onClick={copy} title={label} aria-label={label}>
        <Icon className={`w-4 h-4 ${status === 'copied' ? 'text-status-success' : ''}`} />
      </button>
      <button title={likeLabel} aria-label={likeLabel} aria-pressed={liked} onClick={() => {
        if (reduced) scale.jump(liked ? 1 : 1.16);
        else scale.set(liked ? 1 : 1.16);
        setLiked(!liked);
        if (liked) localStorage.removeItem(key);
        else localStorage.setItem(key, '1');
      }}>
        <span ref={thumb} className="block" style={{ scale: String(scale.get()) }}>
          <ThumbsUp className="w-4 h-4" fill={liked ? 'currentColor' : 'none'} />
        </span>
      </button>
      <span role="status" className={status === 'copyFailed' ? 'text-xs text-status-danger' : 'sr-only'}>{status !== 'copy' && label}</span>
    </div>
  );
}
