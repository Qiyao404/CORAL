// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ConversationScroll } from '../../components/ChatTurns';
import { ReplyActions } from '../../components/ChatControls';
import { Layout } from '../../App';
import { ThemeProvider } from '../../contexts/ThemeContext';

/**
 * 对话页的滚动必须都发生在页面内部，页面本身永远不被滚走。
 *
 * 现场：鼠标停在"历史会话"栏上滚滚轮，整页连同输入框一起往上跑，留下一大片空白。
 * 原因：回复操作栏里有一个绝对定位的读屏文字块，它的定位参照落在了滚动区外面，
 * 于是没被对话滚动区裁剪，把外层主区域撑出上万像素的可滚动空白；滚轮一落到不滚动的区域就带动整页。
 * 组件测试量不出真实布局，这里钉住的是两道结构约束（真实版式靠真机截图核对）。
 */

vi.mock('../../i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));
vi.mock('../../api/client', () => ({
  api: new Proxy({}, {
    get: (_target, prop) => (typeof prop === 'string' && prop !== 'then'
      ? vi.fn(async () => ({ items: [], byStatus: {}, activeProfileId: '', total: 0 }))
      : undefined),
  }),
}));

let mount: HTMLDivElement;
let root: Root;
beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  mount = document.body.appendChild(document.createElement('div'));
  root = createRoot(mount);
});
afterEach(async () => {
  await act(async () => root.unmount());
  mount.remove();
  vi.unstubAllGlobals();
});

it('对话滚动区自己就是定位参照：里面的绝对定位元素归它裁剪', async () => {
  await act(async () => root.render(
    <ConversationScroll runId="run-1"><ReplyActions runId="run-1" text="回答正文" /></ConversationScroll>,
  ));
  const viewport = mount.querySelector('.chat-scroll')!;
  // 前提：出问题的那个元素确实在滚动区里（回复操作栏的读屏文字块是绝对定位的）
  const srOnly = mount.querySelector('.reply-actions span.sr-only');
  expect(srOnly).toBeTruthy();
  expect(viewport.contains(srOnly)).toBe(true);
  expect(viewport.classList.contains('overflow-y-auto')).toBe(true);
  // 滚动区必须是定位元素，绝对定位的后代才会以它为参照、被它的 overflow 裁剪
  expect(viewport.classList.contains('relative')).toBe(true);
});

it('任务定位等到历史轮次出现，定位后再来新内容不抢位置', async () => {
  const show = (ready: boolean) => act(async () => root.render(
    <ConversationScroll runId="now" targetRunId="early">
      {ready && <div data-turn="early">要找的段落</div>}
      <div>当前回复</div>
    </ConversationScroll>,
  ));
  await show(false);
  const viewport = mount.querySelector<HTMLElement>('.chat-scroll')!;
  expect(viewport.querySelector('[data-turn]')).toBeNull();
  Object.defineProperties(viewport, { scrollHeight: { value: 1800 }, clientHeight: { value: 700 } });
  const positions = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return new DOMRect(0, this.dataset.turn ? 360 : 40, 400, 60);
  });
  try {
    await show(true);
    expect(viewport.textContent).toContain('要找的段落');
    expect(viewport.scrollTop).toBe(300);
    viewport.scrollTop = 128;
    await act(async () => { viewport.dispatchEvent(new Event('scroll')); });
    await show(true);
    expect(viewport.scrollTop).toBe(128);
    expect(mount.textContent).toContain('chat.latest');
  } finally { positions.mockRestore(); }
});

/** 页面都是按需加载的：渲染后等它加载完再断言 */
async function renderAt(path: string, ready: string) {
  await act(async () => root.render(<MemoryRouter initialEntries={[path]}><ThemeProvider><Layout /></ThemeProvider></MemoryRouter>));
  for (let i = 0; i < 60 && !mount.querySelector(ready); i++) {
    await act(async () => { await new Promise(r => setTimeout(r, 10)); });
  }
  return mount.querySelector('main')!;
}

it('对话页：主区域自己不滚动（页面整体不会被滚走）', async () => {
  const main = await renderAt('/chat', '.chat-shell');
  expect(main.querySelector('.chat-shell'), main.innerHTML.slice(0, 400)).toBeTruthy(); // 前提：对话页确实渲染在主区域里
  expect(main.classList.contains('overflow-hidden')).toBe(true);
  expect(main.classList.contains('overflow-auto')).toBe(false);
});

it('其他页面：主区域照常可滚动', async () => {
  const main = await renderAt('/tasks', 'h1');
  expect(main.querySelector('h1')).toBeTruthy(); // 前提：这一页加载完了
  expect(main.querySelector('.chat-shell')).toBeFalsy(); // 前提：这一页没有对话页
  expect(main.classList.contains('overflow-auto')).toBe(true);
  expect(main.classList.contains('overflow-hidden')).toBe(false);
});
