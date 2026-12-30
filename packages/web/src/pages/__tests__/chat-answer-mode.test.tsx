// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ChatPage from '../ChatPage';
import { api } from '../../api/client';

/**
 * 回答模式（2026-12-30，用户提出）：对话页输入框旁可以选"详细回答 / 快速回答"。
 *  · 默认详细：发出的任务不带 answerMode（现有标准一个字不改）；
 *  · 切到快速后，发出的任务带 answerMode: 'quick'；选择不写浏览器存储，重开页面回到详细；
 *  · 任务是快速模式时，标题行有"快速回答"的标记，"先汇报阶段性结论"不出现。
 */

const { createRun } = vi.hoisted(() => ({ createRun: vi.fn(async (_payload: { sessionId: string; goal: string; answerMode?: string }) => ({ runId: 'new-run' })) }));

vi.mock('../../api/client', () => {
  const rows = [
    { id: 'a', session_id: 'session-a', status: 'running', workspace_id: 'ws-a' },
    { id: 'b', session_id: 'session-b', status: 'completed', workspace_id: 'ws-b' },
  ].map(row => ({ ...row, goal: row.id, automation_session: false, created_at: '2026-11-01' }));
  return { api: {
    createRun,
    injectRunInput: vi.fn(),
    cancelRun: vi.fn(),
    listRuns: async ({ sessionId }: { sessionId?: string }) => ({ items: rows.filter(r => !sessionId || r.session_id === sessionId) }),
    getRun: async (id: string) => ({ run: rows.find(row => row.id === id), events: [] }),
    getRunEvents: vi.fn(),
    listLlmConfigs: async () => ({ activeProfileId: 'first', items: [] }),
    listWorkspaces: async () => ({ items: [{ id: 'ws-a', name: 'A' }, { id: 'ws-b', name: 'B' }] }),
    commands: async () => ({ items: [] }),
    sessionArtifacts: async () => ({ byRun: {}, filesByRun: {} }),
    workspaceFiles: async () => ({ items: [] }),
    getSessionContextUsage: async () => ({}),
  } };
});
vi.mock('../../i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));

class Stream {
  static last: Stream;
  onmessage?: (event: { data: string }) => void;
  constructor(url: string) { void url; Stream.last = this; }
  close() {}
}
let mount: HTMLDivElement;
let root: Root;
const render = async (url: string) => {
  vi.clearAllMocks();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('EventSource', Stream);
  localStorage.setItem('coral.sessions.prefs', JSON.stringify({ pinned: [], collapsedAt: {}, autoCollapseDays: 0 }));
  mount = document.body.appendChild(document.createElement('div'));
  root = createRoot(mount);
  await act(async () => root.render(<MemoryRouter initialEntries={[url]}><ChatPage /></MemoryRouter>));
  await act(async () => { await new Promise(r => setTimeout(r, 0)); });
};
beforeEach(async () => { await render('/chat?new=1'); });
afterEach(async () => {
  await act(async () => root.unmount());
  mount.remove();
  localStorage.clear();
  vi.unstubAllGlobals();
});

async function typeAndSend(text: string) {
  const area = mount.querySelector('textarea')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(area, text);
    area.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => { area.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
  await act(async () => { await new Promise(r => setTimeout(r, 0)); });
}
const picker = () => mount.querySelector<HTMLSelectElement>('[data-testid="answer-mode"]')!;
async function pick(mode: 'quick' | 'detailed') {
  await act(async () => {
    picker().value = mode;
    picker().dispatchEvent(new Event('change', { bubbles: true }));
  });
}
async function emit(seq: number, type: string, payload: object) {
  await act(async () => Stream.last.onmessage!({ data: JSON.stringify({ eventId: String(seq), seq, type, runId: 'a', payload }) }));
}
const button = (label: string) => [...mount.querySelectorAll('button')].find(b => b.textContent.trim() === label);

describe('对话页 · 回答模式的选择', () => {
  it('默认是详细：下拉显示"详细回答"，发出的任务不带 answerMode', async () => {
    expect(picker().value).toBe('detailed');
    expect(mount.textContent).toContain('chat.answerMode.detailed');
    await typeAndSend('这几种牌的规则是什么');
    expect(createRun).toHaveBeenCalledTimes(1);
    expect(createRun.mock.calls[0][0].answerMode).toBeUndefined();
  });

  it('切到快速回答：发出的任务带 answerMode=quick；选择不写浏览器存储', async () => {
    await pick('quick');
    expect(picker().value).toBe('quick');
    expect(picker().getAttribute('data-mode')).toBe('quick');
    await typeAndSend('只想先扫一眼规则');
    expect(createRun.mock.calls[0][0].answerMode).toBe('quick');
    expect(Object.keys(localStorage).some(k => /answer/i.test(k))).toBe(false);
    expect(JSON.stringify(Object.values(localStorage))).not.toContain('"quick"');
  });

  it('重开页面回到详细（上一个页面切过快速也不留）', async () => {
    await pick('quick');
    await act(async () => root.unmount());
    mount.remove();
    await render('/chat?new=1');
    expect(picker().value).toBe('detailed');
  });
});

describe('对话页 · 任务上的标记', () => {
  it('任务是快速模式（run.created 带 answerMode=quick）：标题行有"快速回答"的标记，"先汇报阶段性结论"不出现', async () => {
    await act(async () => root.unmount());
    mount.remove();
    await render('/chat?session=session-a&run=a');
    await emit(1, 'run.created', { goal: '快问快答', answerMode: 'quick' });
    expect(mount.querySelector('[data-testid="answer-mode-badge"]')?.textContent).toContain('chat.answerMode.badge');
    expect(button('chat.reportNow')).toBeUndefined();
  });

  it('run.created 不带 answerMode：没有标记，"先汇报阶段性结论"在', async () => {
    await act(async () => root.unmount());
    mount.remove();
    await render('/chat?session=session-a&run=a');
    await emit(1, 'run.created', { goal: '正常任务' });
    expect(mount.querySelector('[data-testid="answer-mode-badge"]')).toBeNull();
    expect(button('chat.reportNow')).toBeTruthy();
  });
});
