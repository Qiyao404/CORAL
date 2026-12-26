// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ChatPage from '../ChatPage';
import { api } from '../../api/client';
const { createRun } = vi.hoisted(() => ({ createRun: vi.fn(async () => ({ runId: 'replacement', sessionId: 'new-session' })) }));

vi.mock('../../api/client', () => {
  const rows = [{ id: 'live', status: 'running', created_at: '2026-02-02', goal: '任务' }].map(row => ({ ...row, session_id: 'thread' }));
  return { api: {
    createRun,
    listRuns: vi.fn(async () => ({ items: rows, supportsFollowUp: true })),
    getRun: async (id: string) => ({ run: rows.find(row => row.id === id), events: [] }),
    listWorkspaces: async () => ({ items: [] }),
    commands: async () => ({ items: [] }),
    sessionArtifacts: async () => ({ byRun: {} }),
    getSessionContextUsage: async () => ({}),
  } };
});
vi.mock('../../i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));

class Stream {
  static live: Stream;
  onmessage?: (event: { data: string }) => void;
  constructor(url: string) { if (url === '/api/runs/live/stream') Stream.live = this; }
  close() {}
}
let mount: HTMLDivElement;
let root: Root;
beforeEach(async () => {
  vi.clearAllMocks();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('EventSource', Stream);
  mount = document.body.appendChild(document.createElement('div'));
  root = createRoot(mount);
  await act(async () => root.render(<MemoryRouter><ChatPage /></MemoryRouter>));
});
afterEach(async () => {
  await act(async () => root.unmount());
  mount.remove();
  localStorage.clear();
  vi.unstubAllGlobals();
});

async function emit(seq: number, type: string, payload: object) {
  await act(async () => Stream.live.onmessage!({ data: JSON.stringify({ eventId: String(seq), seq, type, runId: 'live', payload }) }));
}

describe('对话页 · 没送达的用户补充', () => {
  it('任务结束时有没送达的补充 → 列出来（只列没送达的）；点"放回输入框" → 那句话回到输入框', async () => {
    await emit(1, 'run.user_input_received', { inputId: 'ui_1', chars: 9, queued: 1, queuedAt: 1, content: '等一下，先别写文件' });
    await emit(2, 'run.user_input_received', { inputId: 'ui_2', chars: 5, queued: 2, queuedAt: 2, content: '范围改成 C' });
    await emit(3, 'run.user_input_injected', { to: 'main', chars: 9, inputId: 'ui_1' });
    await emit(4, 'run.cancelled', { reason: 'user_cancelled' });
    const box = mount.querySelector('textarea')!;
    // 前提：还没列出没送达的（那条事件还没到），输入框是空的
    expect(mount.querySelector('[data-testid="input-undelivered"]')).toBeNull();
    expect(box.value).toBe('');

    await emit(5, 'run.user_input_undelivered', { count: 1, inputs: [{ inputId: 'ui_2', chars: 5, queuedAt: 2 }], interrupted: false });
    const notice = mount.querySelector('[data-testid="input-undelivered"]')!;
    expect(notice).not.toBeNull();
    expect(notice.textContent).toContain('范围改成 C');
    expect(notice.textContent).not.toContain('等一下，先别写文件');      // 送达过的（ui_1）不列
    expect(notice.textContent).toContain('chat.inputUndeliveredTitle');

    const restore = [...notice.querySelectorAll('button')].find(b => b.textContent === 'chat.inputUndeliveredRestore')!;
    await act(async () => restore.click());
    expect(box.value).toBe('范围改成 C');
  });

  it('输入框里已有文字 → 放回的那句接在后面另起一行；正文没保存的 → 只提示、没有按钮', async () => {
    const box = mount.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box, '我正在写的');
      box.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await emit(1, 'run.cancelled', { reason: 'user_cancelled' });
    await emit(2, 'run.user_input_undelivered', { count: 2, inputs: [{ inputId: 'ui_a', chars: 4, queuedAt: 1 }, { inputId: 'ui_b', chars: 4, queuedAt: 2 }], interrupted: true });
    const notice = mount.querySelector('[data-testid="input-undelivered"]')!;
    expect(notice.textContent).toContain('chat.inputUndeliveredNoContent');
    const restore = [...notice.querySelectorAll('button')].find(b => b.textContent === 'chat.inputUndeliveredRestore');
    // 两条都没有正文（开关关掉）→ 没有"放回"按钮
    expect(restore).toBeUndefined();
    expect(box.value).toBe('我正在写的');
  });

  it('补充都送达了、任务正常结束 → 没有这块提示', async () => {
    await emit(1, 'run.user_input_received', { inputId: 'ui_1', chars: 3, queued: 1, queuedAt: 1, content: '收到' });
    await emit(2, 'run.user_input_injected', { to: 'main', chars: 3, inputId: 'ui_1' });
    await emit(3, 'run.completed', { finalContentPreview: '完成' });
    expect(mount.querySelector('[data-testid="input-undelivered"]')).toBeNull();
  });
});
