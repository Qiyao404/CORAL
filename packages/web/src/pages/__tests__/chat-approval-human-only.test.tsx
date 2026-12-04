// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import ChatPage from '../ChatPage';

/**
 * "必须人工确认"的审批卡片（2026-12-04）。
 * memory_review 的含义是"用户确认这条记忆属实"——卡片上要写明它每次都需要用户本人批准，
 * 而不是只显示一个工具名和一段参数。
 */

const { createRun } = vi.hoisted(() => ({ createRun: vi.fn(async () => ({ runId: 'new-run' })) }));

vi.mock('../../api/client', () => {
  const rows = [{ id: 'a', session_id: 'session-a', status: 'running' }].map(row => ({ ...row, goal: row.id, automation_session: false, created_at: '2026-12-04' }));
  return { api: {
    listRuns: async () => ({ items: rows }),
    getRun: async (id: string) => ({ run: rows.find(row => row.id === id), events: [] }),
    listWorkspaces: async () => ({ items: [{ id: 'ws-a', name: 'A' }] }),
    commands: async () => ({ items: [] }),
    workspaceFiles: async () => ({ items: [] }),
    sessionArtifacts: async () => ({ byRun: {} }),
    getSessionContextUsage: async () => ({}),
    createRun,
  } };
});
vi.mock('../../i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));

class Stream {
  static open = new Set<Stream>();
  onmessage?: (event: { data: string }) => void;
  constructor(readonly url: string) { Stream.open.add(this); }
  close() { Stream.open.delete(this); }
}

let mount: HTMLDivElement;
let root: Root;
beforeEach(async () => {
  vi.clearAllMocks();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('EventSource', Stream);
  localStorage.setItem('coral.workspaceId', 'ws-a');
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

async function openRunningSession() {
  const item = Array.from(mount.querySelectorAll<HTMLElement>('aside p.truncate')).find(p => p.textContent === 'a')!;
  await act(async () => item.click());
}
async function pushApproval(payload: Record<string, unknown>) {
  await act(async () => {
    for (const stream of Stream.open) {
      if (stream.url === '/api/runs/a/stream') {
        stream.onmessage?.({ data: JSON.stringify({ eventId: 'ap-1', seq: 1, type: 'tool.approval_required', runId: 'a', payload }) });
      }
    }
  });
}

it('必须人工确认的审批：卡片上写明"每次都要你批准"', async () => {
  await openRunningSession();
  await pushApproval({ approvalId: 'ap1', tool: 'memory_review', input: { name: 'x.md' }, alwaysConfirm: true });
  const text = mount.textContent ?? '';
  expect(text).toContain('chat.approvalNeeded');
  expect(text).toContain('chat.approvalHumanOnly');
});

it('普通审批不显示这句话（只在"必须人工确认"的审批上出现）', async () => {
  await openRunningSession();
  await pushApproval({ approvalId: 'ap2', tool: 'fs_write', input: { path: 'a.md' }, diff: '+ x' });
  const text = mount.textContent ?? '';
  expect(text).toContain('chat.approvalNeeded');
  expect(text).not.toContain('chat.approvalHumanOnly');
});
