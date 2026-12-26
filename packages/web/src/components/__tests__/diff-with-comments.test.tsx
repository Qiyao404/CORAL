// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DiffWithComments } from '../DiffWithComments';
import { MAX_LINE_COMMENTS, mergeReason, parseDiffRows, type LineComment } from '../diff-comments';

/**
 * 带行级意见的改动预览（2026-12-25）：每个改动行可以留一句意见。
 * 只有算得出文件行号的改动行才能留意见；降级显示的 diff（没有 @@ 头）不能。
 */

vi.mock('../../i18n', () => ({ useI18n: () => ({ t: (key: string, params?: Record<string, any>) => (params ? `${key} ${Object.values(params).join(',')}` : key) }) }));

const DIFF = [
  '--- a/src/timeout.ts',
  '+++ b/src/timeout.ts',
  '@@ -10,4 +10,5 @@',
  ' const a = 1;',
  '-const timeout = 30;',
  '+const timeout = 3000;',
  '+const retries = 2;',
  ' export default a;',
].join('\n');
const DEGRADED = ['[文件过大，已降级为首尾各 60 行对比]', '--- a/x (head)', '-旧行', '+++ b/x (tail)', '+新行'].join('\n');

let mount: HTMLDivElement;
let root: Root;
let comments: LineComment[];
let onChange: ReturnType<typeof vi.fn<(next: LineComment[]) => void>>;
async function render(diff: string, initial: LineComment[] = []) {
  onChange = vi.fn<(next: LineComment[]) => void>();
  comments = initial;
  mount = document.body.appendChild(document.createElement('div'));
  root = createRoot(mount);
  await act(async () => root.render(<DiffWithComments diff={diff} comments={comments} onChange={next => { onChange(next); comments = next; }} />));
}
/** 模拟父组件把新意见写回 state：重挂一次 */
async function rerender(diff: string) {
  await act(async () => root.unmount());
  mount.remove();
  await render(diff, comments);
}
beforeEach(() => { vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true); });
afterEach(async () => {
  await act(async () => root.unmount());
  mount.remove();
  vi.unstubAllGlobals();
});
const type = async (el: HTMLTextAreaElement, text: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(el, text);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
};

describe('哪些行能留意见', () => {
  it('新增行 / 被删行各有一个"留意见"按钮（键是侧别 + 文件行号）；上下文行、文件头没有', async () => {
    await render(DIFF);
    const buttons = [...mount.querySelectorAll('[data-testid^="diff-comment-add-"]')].map(b => b.getAttribute('data-testid'));
    expect(buttons).toEqual(['diff-comment-add-del:11', 'diff-comment-add-add:11', 'diff-comment-add-add:12']);
    expect(mount.textContent).toContain('const timeout = 3000;');
  });

  it('降级显示的 diff：行照常显示，但一个留意见的按钮都没有', async () => {
    expect(parseDiffRows(DEGRADED).some(r => r.kind === 'add')).toBe(true); // 前提：确实有改动行
    await render(DEGRADED);
    expect(mount.querySelectorAll('[data-testid^="diff-comment-add-"]')).toHaveLength(0);
    expect(mount.textContent).toContain('+新行');
  });
});

describe('留意见、改意见、删意见', () => {
  it('点按钮 → 这一行下面出现输入框；打字 → 意见交给父组件（带行号）；写完能看到合成后的反馈', async () => {
    await render(DIFF);
    await act(async () => (mount.querySelector('[data-testid="diff-comment-add-add:12"]') as HTMLElement).click());
    const box = mount.querySelector('[data-testid="diff-comment-input-add:12"]') as HTMLTextAreaElement;
    expect(box).toBeTruthy();
    expect(box.maxLength).toBe(40);

    await type(box, '  重试次数太多了  ');
    // 原样交给父组件（不在打字时去空白——否则词与词之间的空格打不出来）；合成反馈时才去两头空白
    expect(onChange).toHaveBeenLastCalledWith([{ side: 'add', line: 12, text: '  重试次数太多了  ' }]);

    await rerender(DIFF);
    expect(mount.querySelector('[data-testid="diff-comment-preview"]')!.textContent).toBe('逐行意见（+新增行 / -被删行，数字为文件行号）：[+12] 重试次数太多了');
    expect(mount.querySelector('[data-testid="diff-comment-summary"]')!.textContent).toBe('lineComment.summary 1');
  });

  it('删掉：点 × → 意见移除、输入框收起', async () => {
    await rerender(DIFF);
    comments = [{ side: 'del', line: 11, text: '这一行别删' }];
    await act(async () => root.unmount());
    mount.remove();
    await render(DIFF, comments);
    expect(mount.querySelector('[data-testid="diff-comment-box-del:11"]')).toBeTruthy(); // 已有意见的行直接显示输入框

    await act(async () => (mount.querySelector('[data-testid="diff-comment-remove-del:11"]') as HTMLElement).click());

    expect(onChange).toHaveBeenLastCalledWith([]);
  });

  it('同一条意见改字 → 替换，不重复', async () => {
    await render(DIFF, [{ side: 'add', line: 12, text: '旧的' }]);
    await type(mount.querySelector('[data-testid="diff-comment-input-add:12"]') as HTMLTextAreaElement, '新的');
    expect(onChange).toHaveBeenLastCalledWith([{ side: 'add', line: 12, text: '新的' }]);
  });

  it('留满 6 行后：别的行的按钮置灰，并写明上限', async () => {
    const full: LineComment[] = Array.from({ length: MAX_LINE_COMMENTS }, (_, i) => ({ side: 'add', line: 100 + i, text: `意见${i}` }));
    await render(DIFF, full);
    const button = mount.querySelector('[data-testid="diff-comment-add-add:12"]') as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(mount.querySelector('[data-testid="diff-comment-summary"]')!.textContent).toBe('lineComment.summary 6');
    expect(mergeReason('', full).length).toBeLessThanOrEqual(500);
  });
});
