// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ApprovalsPage from '../ApprovalsPage';
import ChatPage from '../ChatPage';
import { mergeReason } from '../../components/diff-comments';

/**
 * 审批卡的行级意见（2026-12-25）：对话页的审批卡和审批中心都能对改动的某一行写意见；
 * 点"拒绝"时，说明和逐行意见合成一条带行号的反馈发给模型；点"批准"时不发。
 * 没留意见时请求和从前一样（只带说明，或什么都不带）。
 */

const DIFF = [
  '--- a/src/timeout.ts',
  '+++ b/src/timeout.ts',
  '@@ -10,4 +10,5 @@',
  ' const a = 1;',
  '-const timeout = 30;',
  '+const timeout = 3000;',
  '+const retries = 2;',
  ' export default a;',
].join('\n');
const FEEDBACK = '逐行意见（+新增行 / -被删行，数字为文件行号）：[+12] 重试次数太多了';

const { resolveApproval, listPendingApprovals, createRun } = vi.hoisted(() => ({
  resolveApproval: vi.fn(async (..._args: any[]) => ({ success: true })),
  listPendingApprovals: vi.fn(),
  createRun: vi.fn(async () => ({ runId: 'replacement', sessionId: 'new-session' })),
}));
vi.mock('../../api/client', () => {
  const rows = [{ id: 'live', status: 'running', created_at: '2026-02-02', goal: '任务' }].map(row => ({ ...row, session_id: 'thread' }));
  return { api: {
    resolveApproval, listPendingApprovals, createRun,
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
async function renderPage(page: 'approvals' | 'chat', route = '/') {
  mount = document.body.appendChild(document.createElement('div'));
  root = createRoot(mount);
  await act(async () => root.render(<MemoryRouter initialEntries={[route]}>{page === 'approvals' ? <ApprovalsPage /> : <ChatPage />}</MemoryRouter>));
  for (let i = 0; i < 6; i++) await act(async () => { await new Promise(r => setTimeout(r, 0)); });
}
beforeEach(async () => {
  vi.clearAllMocks();
  listPendingApprovals.mockResolvedValue({ items: [
    { runId: 'r1', approvalId: 'ap1', kind: 'tool', tool: 'fs_write', input: { path: 'a.md' }, goal: '写个报告', diff: DIFF },
  ] });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('EventSource', Stream);
  localStorage.clear();
});
afterEach(async () => {
  await act(async () => root.unmount());
  mount.remove();
  localStorage.clear();
  vi.unstubAllGlobals();
});
const flush = async () => { for (let i = 0; i < 4; i++) await act(async () => { await new Promise(r => setTimeout(r, 0)); }); };
const buttonNamed = (label: string) => [...mount.querySelectorAll('button')].find(b => b.textContent?.trim() === label)!;
const click = async (el: Element) => { await act(async () => (el as HTMLElement).click()); await flush(); };
function setValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value);
  el.dispatchEvent(new Event('input', { bubbles: true }));
}
const type = async (el: HTMLInputElement | HTMLTextAreaElement, text: string) => { await act(async () => setValue(el, text)); await flush(); };
const commentInput = () => mount.querySelector('[data-testid="diff-comment-input-add:12"]') as HTMLTextAreaElement;
const reasonBox = () => mount.querySelector('input[placeholder="approvals.rejectReasonPlaceholder"], input[placeholder="chat.rejectReasonPlaceholder"]') as HTMLInputElement;

describe('审批中心', () => {
  it('对第 12 行留意见 + 写说明 → 点拒绝：合成一条带行号的反馈发出去', async () => {
    await renderPage('approvals');
    expect(mount.querySelector('[data-testid="diff-with-comments"]')).toBeTruthy(); // 前提：改动预览（带行级意见）在
    await click(mount.querySelector('[data-testid="diff-comment-add-add:12"]')!);
    await type(commentInput(), '重试次数太多了');
    await type(reasonBox(), '再改一版');
    expect(reasonBox().maxLength).toBe(500 - FEEDBACK.length - 1); // 说明框的可用长度给意见让了位

    await click(buttonNamed('approvals.deny'));

    expect(resolveApproval).toHaveBeenCalledTimes(1);
    expect(resolveApproval).toHaveBeenCalledWith('r1', 'ap1', false, undefined, `再改一版\n${FEEDBACK}`);
  });

  it('只留意见、没写说明 → 反馈就是逐行意见；批准时不发任何意见', async () => {
    await renderPage('approvals');
    await click(mount.querySelector('[data-testid="diff-comment-add-add:12"]')!);
    await type(commentInput(), '重试次数太多了');
    await click(buttonNamed('approvals.approve'));
    expect(resolveApproval.mock.calls[0].slice(0, 4)).toEqual(['r1', 'ap1', true, undefined]);
    expect(resolveApproval.mock.calls[0][4]).toBeUndefined(); // 批准不带意见

    await click(buttonNamed('approvals.deny'));
    expect(resolveApproval.mock.calls[1].slice(0, 5)).toEqual(['r1', 'ap1', false, undefined, FEEDBACK]);
  });
});

describe('对话页的审批卡', () => {
  async function openCard() {
    await renderPage('chat');
    await act(async () => Stream.live.onmessage!({ data: JSON.stringify({ eventId: 'e1', seq: 1, type: 'tool.approval_required', runId: 'live', payload: { approvalId: 'ap1', tool: 'fs_write', fileAction: 'modify', workspace: { name: '文档区' }, input: { path: 'a.md' }, diff: DIFF } }) }));
    await flush();
  }

  it('审阅只突出真实变化，随时可切换到原始差异，不丢失行号', async () => {
    await openCard();
    await click(buttonNamed('follow.review'));
    const sheet = mount.querySelector('dialog[open]')!;
    expect(sheet.querySelector('pre')!.textContent).toContain('const timeout = 3000;');
    expect(sheet.querySelector('pre')!.textContent).not.toContain('@@ -10,4');
    expect(sheet.querySelectorAll('[data-change=add]')).toHaveLength(2);
    expect(sheet.querySelectorAll('[data-change=del]')).toHaveLength(1);
    await click(buttonNamed('chat.rawDiff'));
    expect(sheet.querySelector('pre')!.textContent).toContain('@@ -10,4 +10,5 @@');
    expect(sheet.querySelector('[data-testid="diff-comment-add-add:12"]')).toBeTruthy();
    expect(resolveApproval).not.toHaveBeenCalled();
  });

  it('留了意见再拒绝 → 说明 + 逐行意见一起发出去', async () => {
    await openCard();
    expect(mount.querySelector('dialog[open]')).toBeNull();
    expect(mount.textContent).toContain('文档区');
    expect(mount.textContent).toContain('chat.replaceFile');
    await click(buttonNamed('follow.review'));
    expect(mount.querySelector('dialog[open] [data-testid="diff-with-comments"]')).toBeTruthy(); // 前提：审批卡带着改动预览

    await click(mount.querySelector('[data-testid="diff-comment-add-add:12"]')!);
    await type(commentInput(), '重试次数太多了');
    await type(reasonBox(), '再改一版');
    await click(buttonNamed('chat.keepFile'));

    expect(resolveApproval).toHaveBeenCalledTimes(1);
    expect(resolveApproval).toHaveBeenCalledWith('live', 'ap1', false, undefined, `再改一版\n${FEEDBACK}`);
  });

  it('从跟进定位本次确认直接打开审阅，确认一次只授权当前请求', async () => {
    await renderPage('chat', '/chat?session=thread&run=live&approval=ap2');
    await flush();
    await act(async () => Stream.live.onmessage!({ data: JSON.stringify({ eventId: 'e2', seq: 1, type: 'tool.approval_required', runId: 'live', payload: {
      approvalId: 'ap2', tool: 'fs_write', fileAction: 'create', input: { path: 'note.txt' }, diff: DIFF,
    } }) }));
    await flush();
    const sheet = mount.querySelector('dialog[open]')!;
    expect(sheet?.textContent).toContain('note.txt');
    expect(sheet?.textContent).toContain('chat.createFile');
    await click([...sheet.querySelectorAll('button')].find(b => b.textContent?.trim() === 'chat.acceptFile')!);
    expect(resolveApproval).toHaveBeenCalledTimes(1);
    expect(resolveApproval).toHaveBeenCalledWith('live', 'ap2', true, undefined, undefined);
  });

  it('没留意见、也没写说明 → 和从前一样（第 5 个参数是空的）', async () => {
    await openCard();
    await click(buttonNamed('chat.keepFile'));
    expect(resolveApproval).toHaveBeenCalledWith('live', 'ap1', false, undefined, '');
    expect(mergeReason('', [])).toBe('');
  });
});
