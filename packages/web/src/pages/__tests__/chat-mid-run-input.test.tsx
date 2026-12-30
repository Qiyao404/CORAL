// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ChatPage from '../ChatPage';

/**
 * 第三批 · 对话页（2026-12-30）：
 *  · 任务中途补充在对话里留一条常驻气泡（用户反馈：补充确实成功了，但界面上看不出来）；
 *  · 运行中发送的选择条多了"打断并补充"（B8）；
 *  · 发出去却没有下文的工具调用标成"结果未知"（B5）。
 */

const { injectRunInput, switchRunModel } = vi.hoisted(() => ({
  injectRunInput: vi.fn(async () => ({ ok: true, queued: 1, interrupted: true, message: 'ok' })),
  switchRunModel: vi.fn(async () => ({ ok: true, model: 'large', message: 'ok' })),
}));

vi.mock('../../api/client', () => {
  const rows = [{ id: 'live', status: 'running', created_at: '2026-02-02', goal: '任务' }].map(row => ({ ...row, session_id: 'thread' }));
  return { api: {
    injectRunInput,
    switchRunModel,
    listLlmConfigs: async () => ({ activeProfileId: 'first', items: [
      { profileId: 'first', name: '本地', model: 'small', isActive: true },
      { profileId: 'second', name: '备用', model: 'large', isActive: false },
    ] }),
    createRun: vi.fn(),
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
const bubbles = () => mount.querySelector('[data-testid="mid-run-inputs"]');

describe('对话页 · 任务中途补充留痕', () => {
  it('收下时出现一条常驻气泡；送达回执到了状态变成"已送达"；任务结束后气泡还在', async () => {
    expect(bubbles()).toBeNull();
    await emit(1, 'run.user_input_received', { inputId: 'ui_1', chars: 12, queued: 1, queuedAt: 1, content: 'Le Dutch 的规则也要讲' });
    expect(bubbles()).not.toBeNull();
    expect(bubbles()!.textContent).toContain('Le Dutch 的规则也要讲');
    expect(bubbles()!.querySelector('[data-delivered]')!.getAttribute('data-delivered')).toBe('pending');
    expect(bubbles()!.textContent).toContain('chat.midRunPending');

    await emit(2, 'run.user_input_injected', { to: 'main', chars: 12, inputId: 'ui_1' });
    expect(bubbles()!.querySelector('[data-delivered]')!.getAttribute('data-delivered')).toBe('yes');
    expect(bubbles()!.textContent).toContain('chat.midRunDelivered');
    expect(bubbles()!.textContent).not.toContain('chat.midRunPending');

    await emit(3, 'run.completed', { finalContentPreview: '完成' });
    expect(bubbles()).not.toBeNull();
  });

  it('没送达的补充：气泡标成"没送达"；正文没保存的只提示', async () => {
    await emit(1, 'run.user_input_received', { inputId: 'ui_1', chars: 5, queued: 1, queuedAt: 1, content: '范围改成 C' });
    await emit(2, 'run.user_input_received', { inputId: 'ui_2', chars: 4, queued: 2, queuedAt: 2 });
    await emit(3, 'run.cancelled', { reason: 'user_cancelled' });
    await emit(4, 'run.user_input_undelivered', { count: 2, inputs: [{ inputId: 'ui_1', chars: 5, queuedAt: 1 }, { inputId: 'ui_2', chars: 4, queuedAt: 2 }], interrupted: false });
    const states = [...bubbles()!.querySelectorAll('[data-delivered]')].map(el => el.getAttribute('data-delivered'));
    expect(states).toEqual(['no', 'no']);
    expect(bubbles()!.textContent).toContain('chat.midRunUndelivered');
    expect(bubbles()!.textContent).toContain('chat.midRunNoContent');
  });
});

describe('对话页 · 运行中发送的选择条', () => {
  async function typeAndSend(text: string) {
    const area = mount.querySelector('textarea')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(area, text);
      area.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => { area.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
  }
  const button = (label: string) => [...mount.querySelectorAll('button')].find(b => b.textContent.trim() === label);

  it('三个选择：立即补充 / 打断并补充 / 排队；点"打断并补充" → 接口带 mode=interrupt，提示写明已打断', async () => {
    await typeAndSend('换个方向');
    expect(button('chat.injectNow')).toBeTruthy();
    expect(button('chat.injectInterrupt')).toBeTruthy();
    expect(button('chat.injectQueue')).toBeTruthy();
    await act(async () => button('chat.injectInterrupt')!.click());
    expect(injectRunInput).toHaveBeenCalledTimes(1);
    expect(injectRunInput.mock.calls[0]).toEqual(['live', '换个方向', false, 'interrupt']);
    expect(mount.textContent).toContain('chat.interruptDone');
    // 提示不会因为来了一条新事件就消失
    await emit(1, 'loop.step_started', { step: 2, tokensIn: 1, tokensOut: 1 });
    expect(mount.textContent).toContain('chat.interruptDone');
  });
});

describe('对话页 · 中途换模型（B9）', () => {
  it('任务执行中出现"中途换模型"下拉（只列别的配置）；选一份 → 调换模型接口，提示下一步起生效', async () => {
    const select = mount.querySelector<HTMLSelectElement>('[data-testid="run-model-switch"]')!;
    expect(select).not.toBeNull();
    const options = [...select.querySelectorAll('option')].map(o => o.value);
    expect(options).toEqual(['', 'second']); // 当前生效的那份不列（换它没有意义）
    await act(async () => {
      select.value = 'second';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(switchRunModel).toHaveBeenCalledTimes(1);
    expect(switchRunModel).toHaveBeenCalledWith('live', 'second');
    expect(mount.textContent).toContain('chat.modelSwitched');
  });
});

describe('对话页 · 结果未知的工具调用', () => {
  it('发出去却没有下文的调用：卡片标成"结果未知"并说明能不能重做，不再转圈', async () => {
    await emit(1, 'tool.call_started', { step: 1, tool: 'shell_run', callId: 'c1', inputPreview: '{"command":"deploy"}' });
    expect(mount.textContent).not.toContain('execlog.toolUnknown');
    await emit(2, 'tool.outcome_unknown', { callId: 'c1', tool: 'shell_run', step: 1, redo: 'verify_first', reason: 'step_interrupted', process: 'kill_requested' });
    expect(mount.textContent).toContain('execlog.toolUnknown');
    expect(mount.textContent).toContain('execlog.toolUnknownVerify');
    expect(mount.textContent).not.toContain('execlog.toolUnknownSafe');
  });
});
