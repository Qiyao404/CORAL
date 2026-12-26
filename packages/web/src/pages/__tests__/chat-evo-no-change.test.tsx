// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ChatPage from '../ChatPage';

/**
 * 对话页的"复盘留痕"（2026-12-25）：任务跑完后，模型看过这次的过程、决定不改——
 * 服务端发一条 evolution.no_change。界面上在任务收尾处写明是哪个阶段、为什么不改。
 * 以前这种情况什么都不显示，用户分不清"这次没什么可学的"和"有问题、但证据不支持改"。
 */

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
vi.mock('../../i18n', () => ({ useI18n: () => ({ t: (key: string, params?: Record<string, any>) => (params ? `${key} ${Object.values(params).join(',')}` : key) }) }));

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
const note = () => mount.querySelector('[data-testid="evo-no-change"]');

describe('对话页 · 复盘留痕', () => {
  it('任务结束后来了"看过不改"的事件 → 写明阶段、技能和模型的话；没来之前什么都不显示', async () => {
    await emit(1, 'run.started', {});
    await emit(2, 'run.completed', { finalContentPreview: '做完了', steps: 9, toolCalls: 8, tokensIn: 10, tokensOut: 5 });
    expect(note()).toBeNull(); // 前提：还没有这条事件

    await emit(3, 'evolution.no_change', { stage: 'skill_revision', outcome: 'skip', note: '失败来自网络超时，不是技能写法的问题', skillName: 'my-skill' });

    expect(note()).toBeTruthy();
    expect(note()!.textContent).toContain('chat.evoNoChange.title');
    expect(note()!.textContent).toContain('chat.evoNoChange.skill_revision my-skill');
    expect(note()!.textContent).toContain('失败来自网络超时，不是技能写法的问题');
    expect(note()!.textContent).toContain('chat.evoNoChange.byModel'); // 模型的话标明"未经核实"
  });

  it('模型的话只有一个 skip（note 为空）→ 不留一块空的"模型的话"；草案没过校验 → 写明原因', async () => {
    await emit(1, 'run.completed', { finalContentPreview: '做完了', steps: 13, toolCalls: 16, tokensIn: 10, tokensOut: 5 });
    await emit(2, 'evolution.no_change', { stage: 'skill_new', outcome: 'skip', note: '' });
    await emit(3, 'evolution.no_change', { stage: 'profile_update', outcome: 'invalid', note: '模型没有给出可用的稿子' });

    const lines = [...note()!.querySelectorAll('li')].map(li => li.textContent);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('chat.evoNoChange.skill_new');
    expect(lines[0]).not.toContain('chat.evoNoChange.byModel');
    expect(lines[1]).toContain('chat.evoNoChange.invalid 模型没有给出可用的稿子');
  });
});
