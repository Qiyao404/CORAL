// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ConnectorsPage from '../ConnectorsPage';
import { newOwnLineId, sessionOptions } from '../trigger-sessions';
import { zh } from '../../i18n/zh';
import { en } from '../../i18n/en';

/**
 * 触发器的"落点"（2026-12-25）：心跳触发要续接到某条已有会话。以前这里是一个手填会话 ID 的输入框——
 * 用户在界面上根本看不到会话 ID，等于没法用。现在给三个选项：每次开新对话 / 接着某条已有会话继续（从列表里选）/
 * 自己起一条对话线（之后都在这条线里）。评测会话不该被续写，不出现在列表里。
 */

const { listRuns, createTrigger } = vi.hoisted(() => ({ listRuns: vi.fn(), createTrigger: vi.fn() }));
vi.mock('../../api/client', () => {
  const base = {
    listRuns, createTrigger,
    listMcpServers: vi.fn(async () => ({ items: [] })),
    listTriggers: vi.fn(async () => ({ items: [] })),
    getMcpClientConfig: vi.fn(async () => ({ enabled: false })),
  };
  return { api: new Proxy(base, { get: (t, p) => (p in t ? t[p as keyof typeof t] : vi.fn(async () => ({}))) }) };
});
vi.mock('../../i18n', () => ({ useI18n: () => ({ t: (key: string, params?: Record<string, any>) => (params ? `${key} ${Object.values(params).join(',')}` : key) }) }));

const RUNS = [
  { id: 'r3', session_id: 'sess_weekly', goal: '整理本周周报', created_at: '2026-12-25T10:00:00.000Z', status: 'completed' },
  { id: 'r1', session_id: 'sess_paper', goal: '论文第三章的实验', created_at: '2026-12-24T10:00:00.000Z', status: 'completed' },
  { id: 'r2', session_id: 'sess_paper', goal: '继续上一轮', created_at: '2026-12-20T10:00:00.000Z', status: 'completed' },
  { id: 'r4', session_id: 'sess_eval', goal: '评测题 17', created_at: '2026-12-25T12:00:00.000Z', status: 'completed', automation_session: true },
];

let mount: HTMLDivElement;
let root: Root;
beforeEach(async () => {
  vi.clearAllMocks();
  localStorage.setItem('coral.connectors.tab', 'triggers');
  listRuns.mockResolvedValue({ items: RUNS });
  createTrigger.mockResolvedValue({ ok: true, message: '已创建' });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  mount = document.body.appendChild(document.createElement('div'));
  root = createRoot(mount);
  await act(async () => root.render(<MemoryRouter><ConnectorsPage /></MemoryRouter>));
  await flush();
});
afterEach(async () => {
  await act(async () => root.unmount());
  mount.remove();
  localStorage.clear();
  vi.unstubAllGlobals();
});
async function flush() {
  for (let i = 0; i < 6; i++) await act(async () => { await new Promise(r => setTimeout(r, 0)); });
}
const buttonNamed = (label: string) => [...mount.querySelectorAll('button')].find(b => b.textContent?.trim() === label)!;
const click = async (el: Element) => { await act(async () => (el as HTMLElement).click()); await flush(); };
/** 受控输入框打字 / 选择：要走原型上的 setter，React 的 onChange 才会触发 */
function setValue(el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
}
const byPlaceholder = (key: string) => mount.querySelector(`[placeholder="${key}"]`) as HTMLInputElement | HTMLTextAreaElement;
const modeSelect = () => mount.querySelector('[data-testid="trigger-session-mode"]') as HTMLSelectElement;
const pickSelect = () => mount.querySelector('[data-testid="trigger-session-pick"]') as HTMLSelectElement | null;
async function fillBasics() {
  await click(buttonNamed('connectors.newTrigger'));
  await act(async () => { setValue(byPlaceholder('connectors.triggerNamePlaceholder'), '每周跟进'); });
  await act(async () => { setValue(byPlaceholder('connectors.goalPlaceholder'), '接着上回的进度'); });
}
async function chooseMode(mode: string) {
  await act(async () => setValue(modeSelect(), mode));
  await flush();
}
async function create() {
  await click(buttonNamed('connectors.create'));
}

describe('sessionOptions（纯逻辑）', () => {
  it('按会话归并：最近的在前，标题取最新一轮的目标，带轮数', () => {
    expect(sessionOptions(RUNS)).toEqual([
      { sessionId: 'sess_weekly', title: '整理本周周报', lastAt: '2026-12-25T10:00:00.000Z', runs: 1 },
      { sessionId: 'sess_paper', title: '论文第三章的实验', lastAt: '2026-12-24T10:00:00.000Z', runs: 2 },
    ]);
  });

  it('不该被续写的不出现：没有会话的任务、图模式的任务', () => {
    expect(sessionOptions([{ id: 'x' }, { id: 'g', session_id: 'sess_g', mode: 'graph', goal: '图任务' }])).toEqual([]);
  });

  it('自己起的对话线 ID 合法（服务端只收 4–64 位字母 / 数字 / - / _），每次都不一样', () => {
    const a = newOwnLineId();
    const b = newOwnLineId();
    expect(a).toMatch(/^sess_trig_[a-z0-9]+$/);
    expect(a.length).toBeLessThanOrEqual(64);
    expect(a).not.toBe(b);
  });
});

describe('触发器的落点', () => {
  it('默认"每次开新对话"：创建时不带 sessionId，也不去取会话列表', async () => {
    await fillBasics();
    await create();
    expect(createTrigger).toHaveBeenCalledTimes(1); // 前提：表单提交了
    expect(createTrigger.mock.calls[0][0].action).not.toHaveProperty('sessionId');
    expect(listRuns).not.toHaveBeenCalled();
  });

  it('选"接着某条已有会话继续" → 取一次会话列表（评测会话不在里面），创建时带上选中的会话', async () => {
    await fillBasics();
    await chooseMode('existing');
    expect(listRuns).toHaveBeenCalledTimes(1);
    const options = [...pickSelect()!.querySelectorAll('option')].map(o => o.value);
    expect(options).toEqual(['', 'sess_weekly', 'sess_paper']); // 最近的在前；评测会话不出现

    await act(async () => setValue(pickSelect()!, 'sess_paper'));
    await create();
    expect(createTrigger.mock.calls[0][0].action.sessionId).toBe('sess_paper');
  });

  it('没选具体会话就点创建 → 不带 sessionId（不会把空字符串发给服务端）', async () => {
    await fillBasics();
    await chooseMode('existing');
    await create();
    expect(createTrigger.mock.calls[0][0].action).not.toHaveProperty('sessionId');
  });

  it('选"自己起一条对话线" → 创建时带一个自动生成的会话 ID；来回切换选项，这个 ID 不变', async () => {
    await fillBasics();
    await chooseMode('own');
    await chooseMode('new');
    await chooseMode('own');
    await create();
    const id = createTrigger.mock.calls[0][0].action.sessionId;
    expect(id).toMatch(/^sess_trig_[a-z0-9]+$/);
    expect(listRuns).not.toHaveBeenCalled();
  });

  it('会话列表没取到 → 如实说一声；另外两个选项照常可用', async () => {
    listRuns.mockRejectedValueOnce(new Error('接口 500'));
    await fillBasics();
    await chooseMode('existing');
    expect(mount.textContent).toContain('connectors.sessionPickFailed');
    await chooseMode('own');
    await create();
    expect(createTrigger.mock.calls[0][0].action.sessionId).toMatch(/^sess_trig_/);
  });

  it('中英文字典：三档都有文字', () => {
    for (const key of ['connectors.sessionTargetLabel', 'connectors.sessionMode.new', 'connectors.sessionMode.existing', 'connectors.sessionMode.own', 'connectors.sessionPickEmpty', 'connectors.sessionPickFailed', 'connectors.sessionMode.ownHint']) {
      expect(zh[key], `zh ${key}`).toBeTruthy();
      expect(en[key], `en ${key}`).toBeTruthy();
    }
  });
});
