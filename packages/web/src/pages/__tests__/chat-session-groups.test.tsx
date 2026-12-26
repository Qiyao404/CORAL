// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import ChatPage from '../ChatPage';
import { DEFAULT_SESSION_PREFS } from '../session-groups';
import { zh } from '../../i18n/zh';
import { en } from '../../i18n/en';

/**
 * 会话列表的分组与固定（2026-12-25）：已固定 / 进行中 / 等你处理 / 今天 / 更早 / 已收起。
 * 以前列表只按会话排，时间一长就被旧会话淹没。时钟钉在 2026-12-25 10:00。
 */

vi.useFakeTimers({ toFake: ['Date'] });
vi.setSystemTime(new Date('2026-12-25T10:00:00.000'));

const row = (id: string, sessionId: string, goal: string, status: string, created_at: string) => ({ id, session_id: sessionId, goal, status, created_at, mode: 'free' });
/** 本地时间「几天前的 9 点」「今天的几点」——不依赖时区 */
const daysAgo = (n: number) => new Date(2026, 11, 25 - n, 9, 0, 0).toISOString();
const todayAt = (h: number) => new Date(2026, 11, 25, h, 0, 0).toISOString();
let rows: ReturnType<typeof row>[] = [];
const { listRuns, createRun } = vi.hoisted(() => ({ listRuns: vi.fn(), createRun: vi.fn(async () => ({ runId: 'r_new', sessionId: 'sess_new' })) }));
vi.mock('../../api/client', () => {
  const rest = {
    createRun,
    getRun: async (id: string) => ({ run: rows.find(r => r.id === id) ?? null, events: [] }),
    listWorkspaces: async () => ({ items: [] }),
    commands: async () => ({ items: [] }),
    sessionArtifacts: async () => ({ byRun: {} }),
    getSessionContextUsage: async () => ({}),
  };
  return { api: { listRuns, ...rest } };
});
vi.mock('../../i18n', () => ({ useI18n: () => ({ t: (key: string, params?: Record<string, any>) => (params ? `${key} ${Object.values(params).join(',')}` : key) }) }));

class Stream {
  onmessage?: (event: { data: string }) => void;
  constructor() { /* 没有任务在直播，不需要收事件 */ }
  close() {}
}

let mount: HTMLDivElement;
let root: Root;
async function renderPage() {
  mount = document.body.appendChild(document.createElement('div'));
  root = createRoot(mount);
  await act(async () => root.render(<MemoryRouter><ChatPage /></MemoryRouter>));
  for (let i = 0; i < 8; i++) await act(async () => { await new Promise(r => setTimeout(r, 0)); });
}
beforeEach(async () => {
  vi.clearAllMocks();
  vi.setSystemTime(new Date(2026, 11, 25, 10, 0, 0)); // 每条用例都从钉死的时刻开始
  localStorage.clear();
  rows = [
    row('r_a', 'sess_a', '固定的那条', 'completed', daysAgo(20)),
    row('r_b', 'sess_b', '正在跑的', 'running', daysAgo(10)),
    row('r_c', 'sess_c', '等你批的', 'waiting_human', daysAgo(5)),
    row('r_d', 'sess_d', '今天的', 'completed', todayAt(8)),
    row('r_e', 'sess_e', '前两天的', 'completed', daysAgo(2)),
    row('r_f', 'sess_f', '十天没动的', 'completed', daysAgo(10)),
  ];
  listRuns.mockImplementation(async () => ({ items: rows, supportsFollowUp: true }));
  localStorage.setItem('coral.sessions.prefs', JSON.stringify({ ...DEFAULT_SESSION_PREFS, pinned: ['sess_a'] }));
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('EventSource', Stream);
  await renderPage();
});
afterEach(async () => {
  await act(async () => root.unmount());
  mount.remove();
  localStorage.clear();
  vi.unstubAllGlobals();
});
afterAll(() => vi.useRealTimers());

const click = async (el: Element) => { await act(async () => (el as HTMLElement).click()); await act(async () => { await new Promise(r => setTimeout(r, 0)); }); };
const groups = () => [...mount.querySelectorAll('[data-testid="session-group"]')].map(g => g.getAttribute('data-group')!);
const itemsIn = (name: string) => [...mount.querySelector(`[data-group="${name}"]`)!.querySelectorAll('[data-testid="session-item"]')].map(el => el.getAttribute('data-session'));
const item = (sessionId: string) => mount.querySelector(`[data-testid="session-item"][data-session="${sessionId}"]`)!;
const prefs = () => JSON.parse(localStorage.getItem('coral.sessions.prefs') ?? '{}');

describe('会话列表分组', () => {
  it('各就各位：已固定 / 进行中 / 等你处理 / 今天 / 更早；已收起的那组默认折着，只露标题和条数', () => {
    expect(groups()).toEqual(['pinned', 'running', 'waiting', 'today', 'earlier', 'collapsed']);
    expect(itemsIn('pinned')).toEqual(['sess_a']); // 固定的那条二十天没动了，照样在上面
    expect(itemsIn('running')).toEqual(['sess_b']); // 进行中的哪怕十天前开始的也不收起
    expect(itemsIn('waiting')).toEqual(['sess_c']);
    expect(itemsIn('today')).toEqual(['sess_d']);
    expect(itemsIn('earlier')).toEqual(['sess_e']);
    expect(itemsIn('collapsed')).toEqual([]); // 折着：不渲染条目
    expect(mount.querySelector('[data-group="collapsed"]')!.textContent).toContain('chat.group.collapsed');
    expect(mount.querySelector('[data-group="collapsed"]')!.textContent).toContain('(1)');
    expect(item('sess_a').textContent).toContain('固定的那条'); // 前提：条目真的渲染了
  });

  it('点"已收起"的标题 → 展开看到里面的会话；再点收回去', async () => {
    expect(item('sess_f')).toBeNull(); // 前提：折着的时候看不到

    await click(mount.querySelector('[data-testid="session-collapsed-toggle"]')!);

    expect(item('sess_f')).toBeTruthy();
    await click(mount.querySelector('[data-testid="session-collapsed-toggle"]')!);
    expect(item('sess_f')).toBeNull();
  });

  it('搜索时不分组，照旧平铺所有匹配的会话（已收起的也搜得到）', async () => {
    const input = mount.querySelector('input[type="search"]') as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '没动');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise(r => setTimeout(r, 0));
    });

    expect(groups()).toEqual([]);
    expect(item('sess_f')).toBeTruthy(); // 折着的会话搜索时照样出现
    expect(item('sess_a')).toBeNull(); // 不匹配的照旧不出现
  });
});

describe('固定', () => {
  it('点图钉 → 这条会话进"已固定"，偏好存进本地；取消固定 → 回到原来的组', async () => {
    expect(item('sess_e').querySelector('[data-testid="session-pin"]')!.getAttribute('title')).toBe('chat.session.pin');

    await click(item('sess_e').querySelector('[data-testid="session-pin"]')!);

    expect(itemsIn('pinned')).toEqual(['sess_e', 'sess_a']); // 组内按最近活动排
    expect(prefs().pinned).toEqual(['sess_a', 'sess_e']);
    expect(item('sess_e').querySelector('[data-testid="session-pin"]')!.getAttribute('title')).toBe('chat.session.unpin');

    await click(item('sess_e').querySelector('[data-testid="session-pin"]')!);
    expect(itemsIn('pinned')).toEqual(['sess_a']);
    expect(itemsIn('earlier')).toContain('sess_e');
  });

  it('固定的偏好下次打开还在', async () => {
    await click(item('sess_e').querySelector('[data-testid="session-pin"]')!);
    await act(async () => root.unmount());
    mount.remove();
    await renderPage();

    expect(itemsIn('pinned')).toEqual(['sess_e', 'sess_a']); // 组内按最近活动排
  });
});

describe('收起与醒来', () => {
  it('手动收起今天的会话 → 进"已收起"；之后来了新消息 → 自动醒来', async () => {
    await click(item('sess_d').querySelector('[data-testid="session-collapse"]')!);
    expect(itemsIn('collapsed')).toEqual([]);
    expect(mount.querySelector('[data-group="collapsed"]')!.textContent).toContain('(2)');
    expect(typeof prefs().collapsedAt.sess_d).toBe('string');

    // 新消息：一小时后这条会话多了一轮（比收起的时刻新）→ 重新拉列表后回到"今天"
    vi.setSystemTime(new Date(2026, 11, 25, 11, 0, 0));
    rows = [...rows.filter(r => r.id !== 'r_d'), row('r_d2', 'sess_d', '今天的', 'completed', new Date().toISOString())];
    await act(async () => root.unmount());
    mount.remove();
    await renderPage();

    expect(itemsIn('today')).toEqual(['sess_d']);
    expect(mount.querySelector('[data-group="collapsed"]')!.textContent).toContain('(1)'); // 只剩十天没动的那条
  });

  it('自动收起可以关：选"关" → 被 7 天规则收起的会话回到"更早"；偏好记下来', async () => {
    const select = mount.querySelector('[data-testid="session-autocollapse"]') as HTMLSelectElement;
    expect(select.value).toBe('7');

    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(select, '0');
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });

    expect(groups()).toEqual(['pinned', 'running', 'waiting', 'today', 'earlier']);
    expect(itemsIn('earlier')).toEqual(['sess_e', 'sess_f']);
    expect(prefs().autoCollapseDays).toBe(0);
  });

  it('中英文字典：组名、图钉、收起、自动收起都有文字', () => {
    for (const key of ['chat.group.pinned', 'chat.group.running', 'chat.group.waiting', 'chat.group.today', 'chat.group.earlier', 'chat.group.collapsed',
      'chat.session.pin', 'chat.session.unpin', 'chat.session.collapse', 'chat.autoCollapseLabel', 'chat.autoCollapse.off', 'chat.autoCollapse.days', 'chat.autoCollapseHint']) {
      expect(zh[key], `zh ${key}`).toBeTruthy();
      expect(en[key], `en ${key}`).toBeTruthy();
    }
  });
});
