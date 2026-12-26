// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ChatPage from '../ChatPage';
import { zh } from '../../i18n/zh';
import { en } from '../../i18n/en';

/**
 * 证据库全文入口（2026-12-25，量的结果：真实库里 51% 的任务遇到过"结果太长、全文进证据库、模型只拿摘要"）。
 * 以前界面上拿到的也只有裁后的文本，全文没法看。现在操作时间线的那一行上有"查看全文"，
 * 点开在右侧预览抽屉里按编号把全文取回来（一页 6 万字，最多取前 20 万字，超出如实说明）。
 */

const { getRunEvidence, createRun } = vi.hoisted(() => ({ getRunEvidence: vi.fn(), createRun: vi.fn(async () => ({ runId: 'replacement', sessionId: 'new-session' })) }));
vi.mock('../../api/client', () => {
  const rows = [{ id: 'live', status: 'running', created_at: '2026-02-02', goal: '任务' }].map(row => ({ ...row, session_id: 'thread' }));
  return { api: {
    getRunEvidence, createRun,
    listRuns: async () => ({ items: rows, supportsFollowUp: true }),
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
  for (let i = 0; i < 3; i++) await act(async () => { await new Promise(r => setTimeout(r, 0)); });
}
const flush = async () => { for (let i = 0; i < 4; i++) await act(async () => { await new Promise(r => setTimeout(r, 0)); }); };
const click = async (el: Element) => { await act(async () => (el as HTMLElement).click()); await flush(); };
const link = () => mount.querySelector('[data-testid="evidence-open-c1"]');
/** 执行过程默认是折着的：先展开它，再展开第一行操作 */
const openRow = async () => {
  for (let i = 0; i < 2; i++) {
    const button = mount.querySelector('button[aria-expanded="false"]') as HTMLElement | null;
    if (!button) break;
    await click(button);
  }
};

describe('操作时间线上的"查看全文"', () => {
  it('结果太长的那次调用带着证据编号 → 展开这一行能看到"查看全文"；没存证据的调用没有这个入口', async () => {
    await emit(1, 'tool.call_started', { callId: 'c1', tool: 'http_fetch' });
    await emit(2, 'tool.call_started', { callId: 'c2', tool: 'fs_read' });
    await emit(3, 'tool.call_completed', { callId: 'c1', tool: 'http_fetch' });
    await emit(4, 'tool.evidence_saved', { callId: 'c1', tool: 'http_fetch', evidenceId: 'ev-abc123', chars: 709867 });
    expect(mount.querySelector('button[aria-expanded="false"]')).toBeTruthy(); // 前提：这一行还折着

    await openRow(); // 先展开"执行过程"，再展开第一行操作

    expect(link()).toBeTruthy();
    expect(link()!.textContent).toBe('execlog.viewEvidence 709867');
    expect(mount.querySelector('[data-testid="evidence-open-c2"]')).toBeNull();
  });

  it('点"查看全文" → 按编号、分页把全文取回来，在预览抽屉里显示；取完了写明"模型只拿到了摘要"', async () => {
    await emit(1, 'tool.call_started', { callId: 'c1', tool: 'http_fetch' });
    await emit(2, 'tool.evidence_saved', { callId: 'c1', tool: 'http_fetch', evidenceId: 'ev-abc123', chars: 4 });
    await openRow();
    getRunEvidence.mockResolvedValue({ record: { id: 'ev-abc123', tool: 'http_fetch', chars: 4 }, page: '全文内容', offset: 0, limit: 60000, hasMore: false });

    await click(link()!);

    expect(getRunEvidence).toHaveBeenCalledTimes(1);
    expect(getRunEvidence).toHaveBeenCalledWith('live', 'ev-abc123', 0, 60000);
    const text = document.body.textContent ?? '';
    expect(text).toContain('全文内容');
    expect(text).toContain('chat.evidenceNote');
  });

  it('超过 20 万字 → 停在 20 万字，如实写明只显示了多少、全文多少', async () => {
    await emit(1, 'tool.call_started', { callId: 'c1', tool: 'http_fetch' });
    await emit(2, 'tool.evidence_saved', { callId: 'c1', tool: 'http_fetch', evidenceId: 'ev-big', chars: 4300000 });
    await openRow();
    const page = 'x'.repeat(60000);
    getRunEvidence.mockResolvedValue({ record: { id: 'ev-big', tool: 'http_fetch', chars: 4300000 }, page, offset: 0, limit: 60000, hasMore: true });

    await click(link()!);
    await flush();

    expect(getRunEvidence).toHaveBeenCalledTimes(4); // 4 页 × 6 万 = 24 万 → 超过 20 万上限就停
    expect(getRunEvidence.mock.calls.map(c => c[2])).toEqual([0, 60000, 120000, 180000]);
    expect(document.body.textContent).toContain('chat.evidenceTruncated 240000,4300000');
  });

  it('没取到 → 预览抽屉里如实说没取到及原因', async () => {
    await emit(1, 'tool.call_started', { callId: 'c1', tool: 'http_fetch' });
    await emit(2, 'tool.evidence_saved', { callId: 'c1', tool: 'http_fetch', evidenceId: 'ev-gone', chars: 5 });
    await openRow();
    getRunEvidence.mockRejectedValue(new Error('证据记录不存在'));

    await click(link()!);

    expect(document.body.textContent).toContain('chat.evidenceLoadFailed 证据记录不存在');
  });

  it('中英文字典', () => {
    for (const key of ['execlog.viewEvidence', 'chat.evidenceNote', 'chat.evidenceTruncated', 'chat.evidenceLoadFailed']) {
      expect(zh[key], `zh ${key}`).toBeTruthy();
      expect(en[key], `en ${key}`).toBeTruthy();
    }
  });
});
