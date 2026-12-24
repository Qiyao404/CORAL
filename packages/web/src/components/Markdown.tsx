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
    const start = Math.max(now, next.current);
    // 延迟按固定步长累加（0、30、60…），不用"下一个时刻 − 现在"去减：浮点数相减会出现 29.999… 毫秒
    let delay = start - now;
    for (let i = count.current; i < glyphs.length; i++) {
      glyphs[i].animate?.([
        { opacity: 0, filter: 'blur(6px)' }, { opacity: 1, filter: 'blur(0)' },
      ], { duration: 120, delay, easing: 'ease-out', fill: 'backwards' });
      delay += 30;
    }
    next.current = start + 30 * (glyphs.length - count.current);
    count.current = glyphs.length;
  }, [streaming, text, replay]);
  return (
    <div ref={root} className={streaming ? 'markdown markdown-streaming' : 'markdown'}>
      <ReactMarkdown remarkPlugins={[remarkGfm, remarkCjkFriendly]} rehypePlugins={streaming ? [wrapText] : []}
        components={streaming ? liveComponents : components}>{text}</ReactMarkdown>
    </div>
  );
});
