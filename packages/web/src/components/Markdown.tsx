/// <reference lib="es2022.intl" />
import { memo, useLayoutEffect, useRef } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkCjkFriendly from 'remark-cjk-friendly';
import type { Root, Element } from 'hast';

const components: Components = {
  a: ({ href, title, children }) => href
    ? <a href={href} title={title} target="_blank" rel="noopener noreferrer">{children}</a>
    : <>{children}</>,
  // 回答可能引用外部内容，阅读时不主动请求图片。
  img: ({ alt }) => <>{alt}</>,
  table: ({ children }) => <div className="md-table"><table>{children}</table></div>,
};

// 先解析 Markdown，再拆分文本节点；不把标记字符或组合表情拆开。
const segmenter = typeof Intl.Segmenter === 'function' ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;
const Glyphs = memo(function Glyphs({ text }: { text: string }) {
  if (!segmenter) return text;
  return Array.from(segmenter.segment(text), ({ segment, index }) =>
    <span className="md-glyph" key={index}>{segment}</span>);
});
function wrapText() {
  function walk(parent: Root | Element) {
    parent.children.forEach((child, i) => {
      if (child.type === 'element') walk(child);
      else if (child.type === 'text' && child.value.trim()) {
        parent.children[i] = { type: 'element', tagName: 'span', properties: {}, children: [child] };
      }
    });
  }
  return walk;
}
const liveComponents: Components = { ...components, span: ({ children }) => <Glyphs text={String(children)} /> };

/** 新到的字再多，这一批也最多分这么多毫秒放完 */
export const MAX_BATCH_MS = 300;
/** 出场队列最多排在"现在"之后这么多毫秒：模型写得比放得快时，排队的字压缩着放，不越积越多 */
export const MAX_LAG_MS = 250;

/**
 * 这一批字怎么排出场（纯函数，有单元测试）：{ start, step }——第一个字何时出、相邻两个字隔多久。
 * 字少时照旧每字 30 毫秒（看得见的"逐字"）；一批里字多了就缩短间隔，整批不超过 MAX_BATCH_MS；
 * 上一批还没放完又来新的一批时，接在上一批后面，但队尾最多只许排在"现在 + MAX_LAG_MS"。
 * 实测模型每秒写 200～400 字，按每字 30 毫秒放只有每秒 33 字：不设上限的话一万字要放 5 分钟，
 * 模型早写完了、验收打回一换稿，用户看到的就是"回答被截断"（REG-83）。
 */
export function stagger(added: number, now: number, previousTail: number): { start: number; step: number } {
  const start = Math.max(now, Math.min(previousTail, now + MAX_LAG_MS));
  const step = Math.min(30, MAX_BATCH_MS / Math.max(1, added));
  return { start, step };
}

export const Markdown = memo(function Markdown({ text, streaming, replay }: { text: string; streaming?: boolean; replay?: boolean }) {
  const root = useRef<HTMLDivElement>(null);
  const count = useRef(0);
  const next = useRef(0);
  useLayoutEffect(() => {
    if (!streaming || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const glyphs = root.current!.getElementsByClassName('md-glyph');
    if (replay || glyphs.length < count.current) {
      count.current = glyphs.length;
      next.current = 0;
      return;
    }
    const now = performance.now();
    const added = glyphs.length - count.current;
    const { start, step } = stagger(added, now, next.current);
    // 延迟一律是"整数个步长"（0、step、2×step…）：不用"队尾 − 现在"去减——浮点数相减会出现 59.999… 毫秒
    const first = Math.round((start - now) / step) * step;
    const batchStart = now + first;
    let delay = first;
    for (let i = count.current; i < glyphs.length; i++) {
      glyphs[i].animate?.([
        { opacity: 0, filter: 'blur(6px)' }, { opacity: 1, filter: 'blur(0)' },
      ], { duration: 120, delay, easing: 'ease-out', fill: 'backwards' });
      delay += step;
    }
    // 队尾 = 这一批最后一个字的出场时刻（下一个字紧挨着它出，不多等一个步长）
    next.current = batchStart + step * Math.max(0, added - 1);
    count.current = glyphs.length;
  }, [streaming, text, replay]);
  return (
    <div ref={root} className={streaming ? 'markdown markdown-streaming' : 'markdown'}>
      <ReactMarkdown remarkPlugins={[remarkGfm, remarkCjkFriendly]} rehypePlugins={streaming ? [wrapText] : []}
        components={streaming ? liveComponents : components}>{text}</ReactMarkdown>
    </div>
  );
});
