// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { TaskFinder } from '../TaskFinder';

const { listTasks } = vi.hoisted(() => ({ listTasks: vi.fn() }));
vi.mock('../../api/client', () => ({ api: { listTasks } }));
vi.mock('../../i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));

function Location() {
  const { pathname, search } = useLocation();
  return <output>{pathname + search}</output>;
}

let el: HTMLDivElement;
let root: Root;
async function key(value: string, ctrlKey = false) {
  await act(async () => {
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, key: value, ctrlKey }));
  });
}
beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  el = document.body.appendChild(document.createElement('div'));
  root = createRoot(el);
  await act(async () => root.render(<MemoryRouter><TaskFinder /><Location /></MemoryRouter>));
});
afterEach(async () => {
  await act(async () => root.unmount());
  el.remove();
  vi.useRealTimers();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

it('快捷查找忽略迟到的结果，键盘选中任务后进入对应的对话轮次', async () => {
  let done!: (response: unknown) => void;
  listTasks.mockReturnValueOnce(new Promise(resolve => { done = resolve; }));
  await key('k', true);
  await act(async () => { await vi.advanceTimersByTimeAsync(200); });
  expect(listTasks).toHaveBeenCalledOnce();
  const input = el.querySelector('input')!;
  expect(document.activeElement).toBe(input);
  listTasks.mockResolvedValueOnce({ total: 2, items: [
    { taskId: '1', goal: 'first', mode: 'graph' },
    { taskId: '2', goal: 'second', mode: 'free', sessionId: 'x&y' },
  ] });
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'find');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => { await vi.advanceTimersByTimeAsync(200); });
  expect(listTasks).toHaveBeenLastCalledWith(expect.objectContaining({ q: 'find' }));
  await act(async () => done({ items: [{ taskId: '0', goal: 'late' }] }));
  expect(el.textContent).not.toContain('late');
  expect(el.querySelector('[aria-selected=true]')?.textContent).toContain('first');
  await key('ArrowDown');
  expect(el.querySelector('[aria-selected=true]')?.textContent).toContain('second');
  await key('Enter');
  expect(el.querySelector('output')?.textContent).toBe('/chat?session=x%26y&run=2');
  expect(el.querySelector('dialog[open]')).toBeNull();
});

it('查找失败可以重试，退出后不改变当前页面', async () => {
  listTasks.mockRejectedValueOnce(new Error('offline'));
  await key('k', true);
  await act(async () => { await vi.advanceTimersByTimeAsync(200); });
  expect(listTasks).toHaveBeenCalledOnce();
  expect(el.querySelector('[role=alert]')?.textContent).toContain('tasks.loadFailed');
  listTasks.mockResolvedValueOnce({ total: 0, items: [] });
  await act(async () => el.querySelector<HTMLButtonElement>('[role=alert] button')!.click());
  await act(async () => { await vi.advanceTimersByTimeAsync(200); });
  expect(listTasks).toHaveBeenCalledTimes(2);
  expect(el.querySelector('[role=alert]')).toBeNull();
  await key('Escape');
  expect(el.querySelector('dialog[open]')).toBeNull();
  expect(el.querySelector('output')?.textContent).toBe('/');
});
