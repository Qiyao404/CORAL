// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Layout } from '../../App';
import { ThemeProvider } from '../../contexts/ThemeContext';

// 整份文件都在挂载整个应用外壳、连着点好几步：满载时单条用例会超过 5 秒的默认上限（实测 2027-01-01：整套并行跑时两次超时，单跑稳定通过）
vi.setConfig({ testTimeout: 30_000 });

const mocks = vi.hoisted(() => ({
  listPendingApprovals: vi.fn(), listPendingQuestions: vi.fn(), listRuns: vi.fn(),
  listTasks: vi.fn(), cancelRun: vi.fn(), listTriggers: vi.fn(), toggleTrigger: vi.fn(), editRepeat: vi.fn(),
}));
vi.mock('../../i18n', () => ({ useI18n: () => ({ lang: 'zh', t: (key: string) => key }) }));
vi.mock('../../hooks/useGlobalStream', () => ({ useGlobalStream: () => ({ wsConnected: true, revision: 0 }) }));
vi.mock('../../api/client', () => ({
  api: new Proxy(mocks, { get: (target, key) => Reflect.get(target, key) || (async () => ({ items: [], total: 0 })) }),
}));

let mount: HTMLDivElement;
let root: Root;
const click = async (el: HTMLElement) => { expect(el).toBeTruthy(); await act(async () => el.click()); };
const find = (selector: string) => mount.querySelector<HTMLElement>(selector)!;
const waitFor = async (selector: string) => {
  await vi.waitFor(async () => { await act(async () => {}); expect(find(selector)).toBeTruthy(); }, { timeout: 15_000 });
  return find(selector);
};
function Path() {
  const { pathname, search } = useLocation();
  return <output>{pathname + search}</output>;
}
const show = async (path: string) => {
  await act(async () => root.render(<MemoryRouter initialEntries={[path]}><ThemeProvider><Layout /><Path /></ThemeProvider></MemoryRouter>));
};
beforeEach(() => {
  vi.spyOn(Date, 'now').mockReturnValue(new Date('2026-12-01T09:00:00Z').getTime());
  localStorage.setItem('coral.sessions.prefs', JSON.stringify({ pinned: [], collapsedAt: {}, autoCollapseDays: 0 }));
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('EventSource', class { close() {} });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  mount = document.body.appendChild(document.createElement('div'));
  root = createRoot(mount);
  mocks.listRuns.mockImplementation(async params => params?.sessionId ? { items: [], total: 0 } : { items: [{ id: 'latest', goal: '旧会话', status: 'completed', session_id: 's0', mode: 'free', created_at: '2026-12-01' }], total: 1, supportsFollowUp: true });
  mocks.listPendingApprovals.mockResolvedValue({ items: [{ approvalId: 'aa', runId: 'review', sessionId: 's1', kind: 'tool', goal: '写会议纪要', tool: 'fs_write', file: '纪要.md' }] });
  mocks.listPendingQuestions.mockResolvedValue({ items: [{ questionId: 'qq', runId: 'ask', sessionId: 's2', goal: '核对时间', question: '哪天发布？' }] });
  mocks.listTasks.mockResolvedValue({ total: 3, items: [
    { taskId: 'review', goal: '写会议纪要', mode: 'free', status: 'waiting_human', sessionId: 's1' },
    { taskId: 'active', goal: '整理清单', mode: 'free', status: 'executing', sessionId: 's3' },
    { taskId: 'paused', goal: '草稿整理', mode: 'free', status: 'paused', sessionId: 's4' },
  ] });
  mocks.listTriggers.mockResolvedValue({ items: [{ id: 'sch_b', name: '本周汇总', enabled: 1, kind: 'cron', spec: '30 17 * * 5', action_json: JSON.stringify({ goal: '每周整理公告', freshSession: true, mode: 'free' }) }] });
});
afterEach(async () => {
  await act(async () => root.unmount());
  mount.remove();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

it('首页停在新对话，只有一处侧栏，支持起草、收起导航、从高级入口重回工作台', async () => {
  await show('/');
  const welcome = await waitFor('.chat-welcome');
  expect(welcome.textContent).toContain('chat.emptyGoalTitle');
  expect(mount.querySelectorAll('aside')).toHaveLength(1);
  expect(find('aside').textContent).toContain('旧会话');
  expect(find('aside a[href="/follow"]').textContent).toContain('2');
  expect(find('aside a[href="/settings"]')).toBeTruthy();
  expect(find('aside a[href="/dashboard"]')?.closest('details')?.open).toBe(false);
  await click(find('.welcome-actions button'));
  expect(mount.querySelector('textarea')?.value).toContain('chat.');
  await click(find('aside [aria-label="chat.hideHistory"]'));
  expect(find('aside').dataset.compact).toBe('true');
  expect(find('aside a[href="/follow"]')).toBeTruthy();
});

it('跟进只为待处理操作计数，审批不重复，能定位具体轮次、暂停和编辑原计划', async () => {
  await show('/follow');
  const page = await waitFor('.follow-page [data-follow="active"]');
  expect(mocks.listTasks).toHaveBeenCalledWith(expect.objectContaining({ follow: true }));
  expect(find('aside a[href="/follow"]').textContent).toContain('2');
  expect(mount.querySelectorAll('[data-follow="review"]')).toHaveLength(1);
  expect(find('[data-follow="review"] a')?.getAttribute('href')).toBe('/chat?session=s1&run=review&approval=aa');
  expect(find('[data-follow="ask"] a')?.getAttribute('href')).toBe('/chat?session=s2&run=ask');
  expect(find('[data-follow="paused"] a')?.getAttribute('href')).toBe('/chat?session=s4&run=paused');
  expect(page.textContent).toContain('整理清单');
  await click(page.querySelector('button')!);
  expect(mocks.cancelRun).toHaveBeenCalledWith('active');
  await click(find('[data-follow="sch_b"] [data-edit-repeat]'));
  expect(mount.querySelector('textarea')?.value).toBe('每周整理公告');
  await click(find('[data-save-repeat]'));
  expect(mocks.editRepeat).toHaveBeenCalledWith('sch_b', { goal: '每周整理公告', name: '本周汇总', spec: '30 17 * * 5' });
  await click(find('aside [title="chat.startNewSession"]'));
  expect(find('output').textContent).toMatch(/^\/chat\?/);
  expect(find('.chat-welcome')).toBeTruthy();
});

it('需要人工检查的未交付任务计入等我处理，执行中只展示最新步骤，暂停不计入角标', async () => {
  mocks.listTasks.mockResolvedValue({ total: 4, items: [
    { taskId: 'review', mode: 'free', status: 'waiting_human', sessionId: 's1' },
    { taskId: 'blocked', mode: 'free', status: 'completed', endReason: 'delivery_missing', sessionId: 's3', goal: '网页文件' },
    { taskId: 'progress', mode: 'free', status: 'executing', currentStep: '核对上周事项', sessionId: 's5', goal: '纪要' },
    { taskId: 'paused', mode: 'free', status: 'paused', sessionId: 's4', goal: '草稿' },
  ] });
  await show('/');
  const badge = await waitFor('.attention-count');
  expect(badge.textContent).toBe('3');
  await click(find('aside a[href="/follow"]'));
  const step = await waitFor('.running-now [data-follow="progress"]');
  expect(step.textContent).toContain('核对上周事项');
  expect(find('.needs-review [data-follow="blocked"] a')?.getAttribute('href')).toBe('/chat?session=s3&run=blocked');
  expect(mount.querySelectorAll('[data-follow="review"]')).toHaveLength(1);
  expect(find('[data-follow="paused"]')?.closest('.needs-review')).toBeNull();
});

it('跟进加载部分失败时仍能处理问题，明确提示无法刷新，不误报全部已处理', async () => {
  mocks.listPendingApprovals.mockRejectedValue(new Error('offline'));
  await show('/follow');
  expect((await waitFor('[data-follow="ask"]')).textContent).toContain('哪天发布？');
  expect(find('.follow-page [role=alert]')).toBeTruthy();
  expect(find('.follow-page').textContent).not.toContain('follow.clear');
});
