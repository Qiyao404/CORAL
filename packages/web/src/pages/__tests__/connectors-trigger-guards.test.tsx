// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import ConnectorsPage from '../ConnectorsPage';

/**
 * 连接器页"触发器"页签上的护栏入口（2026-12-18）：创建时可填单轮时限；每个触发器可改时限、可看最近执行记录。
 * 防重叠本身在服务端自动生效，这里只把"因重叠跳过"如实显示出来。
 */

const row = (over: Record<string, unknown> = {}) => ({
  id: 'sch_1', name: '每日摘要', enabled: 1, kind: 'interval', spec: '3600', action_json: JSON.stringify({ mode: 'free', goal: '写摘要' }),
  last_fired_at: null, next_fire_at: null, fire_count: 0, last_error: null, max_duration_min: null, ...over,
});
const { createTrigger, setTriggerLimit, listTriggerExecutions, listTriggers } = vi.hoisted(() => ({
  createTrigger: vi.fn(async (..._a: any[]) => ({ ok: true })),
  setTriggerLimit: vi.fn(async (..._a: any[]) => ({ ok: true, message: '单轮时限已设为 45 分钟' })),
  listTriggerExecutions: vi.fn(async (..._a: any[]) => ({ items: [
    { firedAt: '2026-06-01T02:05:00.000Z', runId: 'r_9', status: 'skipped', detail: '上一轮（r_8）还在运行，本次跳过', runIdNote: undefined },
    { firedAt: '2026-06-01T02:00:00.000Z', runId: 'r_8', status: 'started', detail: null },
    { firedAt: '2026-06-01T01:00:00.000Z', runId: 'r_7', status: 'timed_out', detail: '超过单轮时限（5 分钟），已取消' },
  ] })),
  listTriggers: vi.fn(async (..._a: any[]) => ({ items: [row()] })),
}));
vi.mock('../../api/client', () => ({
  api: {
    listMcpServers: async () => ({ items: [] }), listTriggers,
    createTrigger, setTriggerLimit, listTriggerExecutions,
  },
}));
vi.mock('../../i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));

let mount: HTMLDivElement;
let root: Root;
beforeEach(async () => {
  vi.clearAllMocks();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  localStorage.setItem('coral.connectors.tab', 'triggers');
  mount = document.body.appendChild(document.createElement('div'));
  root = createRoot(mount);
  await act(async () => root.render(<MemoryRouter><ConnectorsPage /></MemoryRouter>));
});
afterEach(async () => {
  await act(async () => root.unmount());
  mount.remove();
  localStorage.clear();
  vi.unstubAllGlobals();
});

const buttonNamed = (label: string) => [...mount.querySelectorAll('button')].find(b => b.textContent?.trim() === label)!;
async function typeInto(el: Element, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

it('从失败记录直达触发器，列表请求失败不能当成没有触发器', async () => {
  localStorage.setItem('coral.connectors.tab', 'mcp');
  listTriggers.mockRejectedValueOnce(new Error('offline'));
  await act(async () => root.render(<MemoryRouter key="direct" initialEntries={['/connectors?tab=triggers']}><ConnectorsPage /></MemoryRouter>));
  expect(listTriggers).toHaveBeenCalledTimes(2);
  expect(mount.textContent).not.toContain('connectors.triggersEmpty');
  expect(mount.querySelector('[role=alert]')?.textContent).toContain('tasks.retry');
  await act(async () => buttonNamed('tasks.retry').click());
  expect(mount.textContent).toContain('每日摘要');
});

it('新触发器提交失败保留参数，修正后再提交才收起表单', async () => {
  await act(async () => buttonNamed('connectors.newTrigger').click());
  const name = () => mount.querySelector<HTMLInputElement>('input[placeholder="connectors.triggerNamePlaceholder"]');
  expect(name()).toBeTruthy();
  await typeInto(name()!, '留住名称');
  createTrigger.mockRejectedValueOnce(new Error('执行间隔太短'));
  await act(async () => buttonNamed('connectors.create').click());
  expect(createTrigger).toHaveBeenCalledTimes(1);
  expect(mount.textContent).toContain('执行间隔太短');
  expect(name()?.value).toBe('留住名称');
  await act(async () => buttonNamed('connectors.create').click());
  expect(createTrigger).toHaveBeenCalledTimes(2);
  expect(name()).toBeNull();
});

it('创建触发器：填了时限 → 随创建请求发出；没填 → 发 null（不限）', async () => {
  await act(async () => buttonNamed('connectors.newTrigger').click());
  const inputs = mount.querySelectorAll<HTMLInputElement>('input');
  const name = [...inputs].find(i => i.placeholder === 'connectors.triggerNamePlaceholder')!;
  const limit = [...inputs].find(i => i.placeholder === 'connectors.maxDurationPlaceholder')!;
  expect(name).toBeTruthy(); // 前提：新建表单打开了
  expect(limit).toBeTruthy(); // 前提：表单上有时限输入框
  await typeInto(name, '巡检');
  await typeInto(limit, '30');
  await act(async () => buttonNamed('connectors.create').click());
  expect(createTrigger).toHaveBeenCalledTimes(1);
  expect(createTrigger.mock.calls[0][0]).toMatchObject({ name: '巡检', maxDurationMin: 30 });

  await act(async () => buttonNamed('connectors.newTrigger').click());
  const again = [...mount.querySelectorAll<HTMLInputElement>('input')];
  await typeInto([...again].find(i => i.placeholder === 'connectors.triggerNamePlaceholder')!, '巡检二');
  await act(async () => buttonNamed('connectors.create').click());
  expect(createTrigger.mock.calls[1][0]).toMatchObject({ name: '巡检二', maxDurationMin: null });
});

it('给已有触发器改时限 → 调修改接口；清空再设定 → 传 null（取消时限）', async () => {
  const limit = [...mount.querySelectorAll<HTMLInputElement>('input')].find(i => i.placeholder === 'connectors.maxDurationPlaceholder')!;
  expect(limit).toBeTruthy(); // 前提：卡片上有时限输入框
  await typeInto(limit, '45');
  await act(async () => buttonNamed('connectors.maxDurationSave').click());
  expect(setTriggerLimit).toHaveBeenLastCalledWith('sch_1', 45);
  await typeInto(limit, '');
  await act(async () => buttonNamed('connectors.maxDurationSave').click());
  expect(setTriggerLimit).toHaveBeenLastCalledWith('sch_1', null);
});

it('不合法的时限（服务端拒绝）→ 原因显示在页面上，不悄悄吞掉', async () => {
  setTriggerLimit.mockRejectedValueOnce(new Error('单轮时限须为 1–1440 的整数分钟（留空 = 不限）'));
  const limit = [...mount.querySelectorAll<HTMLInputElement>('input')].find(i => i.placeholder === 'connectors.maxDurationPlaceholder')!;
  await typeInto(limit, '0');
  await act(async () => buttonNamed('connectors.maxDurationSave').click());
  expect(setTriggerLimit).toHaveBeenCalledWith('sch_1', 0);
  expect(mount.textContent ?? '').toContain('单轮时限须为 1–1440 的整数分钟');
});

it('最近执行：点开 → 取记录并按结果标出（已发射 / 因重叠跳过 / 超时取消），再点收起', async () => {
  expect(listTriggerExecutions).not.toHaveBeenCalled();
  await act(async () => buttonNamed('connectors.execHistory').click());
  expect(listTriggerExecutions).toHaveBeenCalledWith('sch_1', 5);
  const text = mount.textContent ?? '';
  expect(text).toContain('connectors.execSkipped');
  expect(text).toContain('上一轮（r_8）还在运行'); // 说明里带着上一轮的 run
  expect(text).toContain('connectors.execStarted');
  expect(text).toContain('connectors.execTimedOut');
  expect(text).toContain('超过单轮时限（5 分钟），已取消');
  await act(async () => buttonNamed('connectors.execHistory').click());
  expect(mount.textContent ?? '').not.toContain('connectors.execTimedOut');
});
