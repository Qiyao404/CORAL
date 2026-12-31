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

const { createRun, resolveApproval } = vi.hoisted(() => ({
  createRun: vi.fn(async () => ({ runId: 'new-run' })),
  resolveApproval: vi.fn(async () => ({ success: true })),
}));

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
    resolveApproval,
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

// ─── 拒绝并说明（2026-12-18）：拒绝时留的话随请求发出去；批准不看理由框 ───

const reasonBox = () => mount.querySelector<HTMLInputElement>('input[placeholder="chat.rejectReasonPlaceholder"]')!;
const buttonNamed = (label: string) => [...mount.querySelectorAll('button')].find(b => b.textContent?.trim() === label)!;
async function typeInto(el: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

it('待审批时不显示正在执行或猜测的计划，审批提交期间不重复发送，失败后保留意见', async () => {
  await openRunningSession();
  await pushApproval({ approvalId: 'ap6', tool: 'fs_write', input: { path: 'review.md' }, diff: '+ x' });
  await act(async () => buttonNamed('follow.review').click());
  await typeInto(reasonBox(), '保留原稿');
  expect(mount.textContent).toContain('chat.approvalNeeded');
  expect(mount.textContent).not.toContain('chat.executing');
  expect(mount.textContent).not.toContain('execlog.planning');
  expect(mount.textContent).not.toContain('execlog.waitingAgent');
  let reject!: (error: Error) => void;
  resolveApproval.mockReturnValueOnce(new Promise((_, r) => { reject = r; }));
  await act(async () => buttonNamed('chat.reject').click());
  expect(resolveApproval).toHaveBeenCalledWith('a', 'ap6', false, undefined, '保留原稿');
  expect(buttonNamed('chat.acceptFile').disabled).toBe(true);
  expect(buttonNamed('chat.reject').disabled).toBe(true);
  await act(async () => buttonNamed('chat.acceptFile').click());
  expect(resolveApproval).toHaveBeenCalledOnce();
  await act(async () => reject(new Error('超时')));
  expect(mount.querySelector('[role="alert"]')?.textContent).toContain('chat.approvalFailed');
  expect(reasonBox().value).toBe('保留原稿');
  expect(buttonNamed('chat.reject').disabled).toBe(false);
});

it('拒绝并说明：写了理由再点拒绝 → 理由随请求发出去（工具与审批编号都对得上）', async () => {
  resolveApproval.mockClear();
  await openRunningSession();
  await pushApproval({ approvalId: 'ap3', tool: 'fs_write', input: { path: 'a.md' }, diff: '+ x' });
  await act(async () => buttonNamed('follow.review').click());
  expect(reasonBox()).toBeTruthy(); // 前提：卡片上有理由框
  await typeInto(reasonBox(), '换个文件名，别覆盖原文件');
  await act(async () => buttonNamed('chat.reject').click());
  expect(resolveApproval).toHaveBeenCalledTimes(1);
  expect(resolveApproval).toHaveBeenCalledWith('a', 'ap3', false, undefined, '换个文件名，别覆盖原文件');
});

it('没写理由直接拒绝 → 照常发请求，理由是空串（服务端当作没写，文案与原来一样）', async () => {
  resolveApproval.mockClear();
  await openRunningSession();
  await pushApproval({ approvalId: 'ap4', tool: 'fs_write', input: { path: 'b.md' }, diff: '+ y' });
  await act(async () => buttonNamed('chat.reject').click());
  expect(resolveApproval).toHaveBeenCalledWith('a', 'ap4', false, undefined, '');
});

it('批准不看理由框：即使写了字，也不随"批准"发出去', async () => {
  resolveApproval.mockClear();
  await openRunningSession();
  await pushApproval({ approvalId: 'ap5', tool: 'fs_write', input: { path: 'c.md' }, diff: '+ z' });
  await act(async () => buttonNamed('follow.review').click());
  await typeInto(reasonBox(), '随便写的');
  await act(async () => buttonNamed('chat.acceptFile').click());
  expect(resolveApproval).toHaveBeenCalledWith('a', 'ap5', true, undefined, undefined);
});
