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

it('从任务中心打开工作流按任务编号回到当次执行，旧任务仍打开详情页', async () => {
  listTasks.mockResolvedValue({ total: 2, items: [
    { taskId: 'r_flow', mode: 'graph', status: 'completed', goal: '本周报表' },
    { taskId: 't_old', status: 'completed', goal: '历史任务' },
  ] });
  await act(async () => root.render(<MemoryRouter><TasksPage /></MemoryRouter>));
  expect(listTasks).toHaveBeenCalledOnce();
  expect(el.querySelector('a[href="/workflows?run=r_flow"]')?.textContent).toContain('本周报表');
  expect(el.querySelector('a[href="/tasks/t_old"]')?.textContent).toContain('历史任务');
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

it('从搜索结果进入任务中心，换状态保留搜索、重置分页，无结果可清空条件', async () => {
  listTasks.mockResolvedValue({ items: [], total: 0 });
  await act(async () => root.render(<MemoryRouter initialEntries={['/tasks?q=QA&page=3']}><TasksPage /></MemoryRouter>));
  expect(listTasks).toHaveBeenCalledWith(expect.objectContaining({ offset: 60, q: 'QA' }));
  expect(el.querySelector<HTMLInputElement>('input[type=search]')?.value).toBe('QA');
  await act(async () => Array.from(el.querySelectorAll('button')).find(b => b.textContent === 'tasks.statusPaused')!.click());
  expect(listTasks).toHaveBeenLastCalledWith(expect.objectContaining({ q: 'QA', status: 'paused', offset: 0 }));
  expect(el.textContent).toContain('tasks.noMatches');
  await act(async () => Array.from(el.querySelectorAll('button')).find(b => b.textContent === 'tasks.reset')!.click());
  expect(listTasks).toHaveBeenLastCalledWith(expect.objectContaining({ q: undefined, status: undefined, offset: 0 }));
  expect(el.textContent).toContain('tasks.emptyTitle');
});

it('任务列表自动刷新失败保留上次结果，显式重试能恢复', async () => {
  listTasks.mockResolvedValueOnce({ items: [{ taskId: 'keep', goal: '上次的结果', status: 'completed' }], total: 1 });
  const render = (revision: number) => act(async () => root.render(<MemoryRouter><TasksPage revision={revision} /></MemoryRouter>));
  await render(0);
  expect(el.textContent).toContain('上次的结果');
  listTasks.mockRejectedValueOnce(new Error('offline'));
  await render(1);
  expect(el.querySelector('[role=alert]')?.textContent).toContain('tasks.retry');
  expect(el.textContent).toContain('上次的结果');
  listTasks.mockResolvedValueOnce({ items: [], total: 0 });
  await act(async () => el.querySelector<HTMLButtonElement>('[role=alert] button')!.click());
  expect(el.querySelector('[role=alert]')).toBeNull();
  expect(el.textContent).not.toContain('上次的结果');
});

it('空白工作台发现模型未填密钥时引导设置，仍能给免密服务新建任务', async () => {
  stats.mockResolvedValue({ tasks: { total: 0, byStatus: {}, successRate: 0 }, agents: { total: 0, byStatus: {} }, skills: { available: 1, domains: [] }, system: { demoMode: false, hasApiKey: false } });
  listTasks.mockResolvedValue({ items: [], total: 0 });
  await act(async () => root.render(<MemoryRouter><DashboardPage /></MemoryRouter>));
  expect(stats).toHaveBeenCalledOnce();
  expect(el.querySelector('.new-task-link')?.getAttribute('href')).toBe('/settings?section=models');
  expect(el.textContent).toContain('dashboard.modelHint');
  expect(el.querySelectorAll('a[href="/settings?section=models"]')).toHaveLength(1);
  expect(el.querySelectorAll('a[href="/chat?new=1"]')).toHaveLength(1);
});

it('控制台首次使用只给一个新建入口，不给空任务计算完成占比', async () => {
  stats.mockResolvedValue({ tasks: { total: 0, byStatus: {}, successRate: 0 }, agents: { total: 0, byStatus: {} }, skills: { available: 1, domains: [] }, system: { demoMode: false } });
  listTasks.mockResolvedValue({ items: [], total: 0 });
  await act(async () => root.render(<MemoryRouter><DashboardPage /></MemoryRouter>));
  expect(stats).toHaveBeenCalledOnce();
  expect(el.querySelectorAll('a[href="/chat?new=1"]')).toHaveLength(1);
  expect(el.textContent).toContain('dashboard.emptyTitle');
  expect(el.querySelector('a[href="/settings?section=models"]')).toBeTruthy();
  expect(el.querySelector('a[href="/settings?section=workspaces"]')).toBeTruthy();
  expect(el.textContent).not.toContain('dashboard.successRate');
  expect(el.querySelector('a[href="/skills"]')).toBeTruthy();
});

it('统计不可用时仍能打开最近任务，待办仍然独立取数', async () => {
  stats.mockRejectedValue(new Error('stats offline'));
  listTasks.mockResolvedValue({ items: [{ taskId: 'r', sessionId: 's', mode: 'free', goal: '访谈摘要', status: 'completed' }] });
  await act(async () => root.render(<MemoryRouter><DashboardPage /></MemoryRouter>));
  expect(stats).toHaveBeenCalledOnce();
  expect(el.querySelector('[role=alert]')?.textContent).toContain('tasks.retry');
  expect(el.querySelector('a[href*="run=r"]')?.textContent).toContain('访谈摘要');
  expect(el.querySelector('[data-testid="pending-partial"]')).toBeTruthy();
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
