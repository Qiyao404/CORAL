// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, it, expect, vi } from 'vitest';
import TasksPage from '../TasksPage';
import DashboardPage from '../DashboardPage';
import { useGlobalStream } from '../../hooks/useGlobalStream';

const { listTasks, stats } = vi.hoisted(() => ({ listTasks: vi.fn(), stats: vi.fn() }));
vi.mock('../../api/client', () => ({ api: { listTasks, stats } }));
vi.mock('../../i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));

let el: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  el = document.body.appendChild(document.createElement('div'));
  root = createRoot(el);
});
afterEach(async () => {
  await act(async () => root.unmount());
  el.remove();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
  vi.useRealTimers();
});

it('任务中心的旧筛选失败不会抹掉新结果，链接回到对应会话轮次', async () => {
  let reject!: (e: Error) => void;
  listTasks.mockReturnValueOnce(new Promise((_, fail) => { reject = fail; }));
  listTasks.mockResolvedValueOnce({ total: 1, items: [
    { taskId: 'r_a', mode: 'free', sessionId: 's&x', status: 'paused', goal: '暂停的轮次' },
  ] });
  await act(async () => root.render(<MemoryRouter><TasksPage /></MemoryRouter>));
  await act(async () => Array.from(el.querySelectorAll('button')).find(b => b.textContent === 'tasks.statusPaused')!.click());
  expect(listTasks).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'paused' }));
  await act(async () => reject(new Error('offline')));
  expect(el.querySelector('a[href*="run=r_a"]')?.getAttribute('href')).toBe('/chat?session=s%26x&run=r_a');
  expect(el.querySelector('a[href="/chat?new=1"]')).not.toBeNull();
});

it('控制台状态可直达筛选结果，刷新失败时保留已加载的任务并提示重试', async () => {
  vi.useFakeTimers();
  stats.mockResolvedValueOnce({
    tasks: { total: 2, byStatus: { paused: 2 }, successRate: 0 },
    agents: { total: 0, byStatus: {} }, skills: { domains: [] }, system: { demoMode: false },
  });
  listTasks.mockResolvedValueOnce({ items: [{ taskId: 'r', goal: '已保存的任务', status: 'paused' }] });
  await act(async () => root.render(<MemoryRouter><DashboardPage /></MemoryRouter>));
  expect(el.textContent).toContain('已保存的任务');
  expect(el.querySelector('a[href="/tasks?status=paused"]')?.textContent).toContain('2');
  stats.mockRejectedValueOnce(new Error('offline'));
  listTasks.mockRejectedValueOnce(new Error('offline'));
  await act(async () => { await vi.advanceTimersByTimeAsync(10000); });
  expect(el.textContent).toContain('已保存的任务');
  expect(el.querySelector('[role="alert"]')?.textContent).toContain('tasks.retry');
});

it('侧栏按执行中的任务数统计，重连后忽略旧连接的关闭和迟到响应', async () => {
  vi.useFakeTimers();
  const sockets: any[] = [];
  vi.stubGlobal('WebSocket', class {
    constructor(readonly url: string) { sockets.push(this); }
    close() {}
  });
  listTasks.mockResolvedValue({ total: 0, items: [] });
  let finish!: (value: any) => void;
  stats.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  stats.mockResolvedValueOnce({ tasks: { byStatus: { planning: 1, executing: 2, completed: 6 } } });
  function Counter() {
    const { runningTasks, wsConnected, revision } = useGlobalStream();
    return <MemoryRouter><span data-count>{String(wsConnected)}/{runningTasks}</span><TasksPage revision={revision} /></MemoryRouter>;
  }
  await act(async () => root.render(<Counter />));
  expect(sockets[0].url).toMatch(/\/ws\/events\?scope=tasks$/);
  await act(async () => sockets[0].onopen());
  await act(async () => sockets[0].onclose());
  await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
  expect(sockets).toHaveLength(2);
  await act(async () => sockets[1].onopen());
  await act(async () => finish({ tasks: { byStatus: { executing: 120 } } }));
  expect(el.querySelector('[data-count]')?.textContent).toBe('true/3');
  expect(listTasks).toHaveBeenCalled();
  listTasks.mockClear();
  listTasks.mockResolvedValue({ total: 1, items: [{ taskId: 'r', status: 'completed', goal: '更新后的任务' }] });
  stats.mockResolvedValueOnce({ tasks: { byStatus: { executing: 2 } } });
  await act(async () => {
    for (const type of ['run.completed', 'loop.delta', 'loop.delta']) sockets[1].onmessage({ data: JSON.stringify({ type, taskId: 'r' }) });
    await vi.advanceTimersByTimeAsync(500);
  });
  expect(stats).toHaveBeenCalledTimes(3);
  expect(el.querySelector('[data-count]')?.textContent).toBe('true/2');
  expect(listTasks).toHaveBeenCalledOnce();
  expect(el.textContent).toContain('更新后的任务');
});
