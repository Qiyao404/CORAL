// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import ApprovalsPage from '../ApprovalsPage';

/** 审批中心（跨 run 的待审批列表）：拒绝时留的说明随请求发出去（"拒绝并说明"，2026-12-18） */

const { resolveApproval, listPendingApprovals } = vi.hoisted(() => ({
  resolveApproval: vi.fn(async (..._args: any[]) => ({ success: true })),
  listPendingApprovals: vi.fn(async () => ({ items: [
    { runId: 'r1', approvalId: 'ap1', kind: 'tool', tool: 'fs_write', input: { path: 'a.md' }, goal: '写个报告' },
  ] })),
}));
vi.mock('../../api/client', () => ({ api: { listPendingApprovals, resolveApproval } }));
vi.mock('../../i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));

let mount: HTMLDivElement;
let root: Root;
beforeEach(async () => {
  resolveApproval.mockClear();
  listPendingApprovals.mockClear();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  mount = document.body.appendChild(document.createElement('div'));
  root = createRoot(mount);
  await act(async () => root.render(<MemoryRouter><ApprovalsPage /></MemoryRouter>));
});
afterEach(async () => {
  await act(async () => root.unmount());
  mount.remove();
  vi.unstubAllGlobals();
});

const reasonBox = () => mount.querySelector<HTMLInputElement>('input[placeholder="approvals.rejectReasonPlaceholder"]')!;
const buttonNamed = (label: string) => [...mount.querySelectorAll('button')].find(b => b.textContent?.trim() === label)!;

it('节点审批可回到当次工作流继续处理', async () => {
  const item = { runId: 'r_flow', approvalId: 'ap2', kind: 'node', node: 'second', skill: 'review', input: { n: 3 }, goal: '复核' };
  listPendingApprovals.mockResolvedValueOnce({ items: [item] } as any);
  await act(async () => root.render(<MemoryRouter key="flow"><ApprovalsPage /></MemoryRouter>));
  expect(mount.textContent).toContain('second');
  expect(mount.querySelector('a[title="r_flow"]')?.getAttribute('href')).toBe('/workflows?run=r_flow');
});

it('指定审批优先展示，确认后仍能回到原对话且不会误指向下一项', async () => {
  const other = { runId: 'ra', approvalId: 'other', kind: 'tool', tool: 'fs_write', input: { path: 'a.md' }, goal: '任务甲' };
  const chosen = { ...other, sessionId: 'sb', runId: 'rb', approvalId: 'selected', input: { path: 'b.md' }, goal: '任务乙' };
  listPendingApprovals.mockResolvedValueOnce({ items: [other, chosen] });
  await act(async () => root.render(<MemoryRouter key="selected" initialEntries={['/approvals?approval=selected']}><ApprovalsPage /></MemoryRouter>));
  expect(mount.querySelectorAll('pre')).toHaveLength(2);
  expect(mount.querySelector('pre')?.textContent).toContain('b.md');
  listPendingApprovals.mockResolvedValueOnce({ items: [other] });
  await act(async () => buttonNamed('approvals.approve').click());
  expect(resolveApproval).toHaveBeenCalledWith('rb', 'selected', true, undefined, undefined);
  expect(mount.querySelector('pre')?.textContent).toContain('a.md');
  expect(mount.querySelector('[role=status] a')?.getAttribute('href')).toBe('/chat?session=sb&run=rb');
});

it('初次加载失败不会声称没有待办，重试才显示已确认的结果', async () => {
  expect(reasonBox()).toBeTruthy();
  listPendingApprovals.mockRejectedValueOnce(new TypeError('offline'));
  await act(async () => root.render(<MemoryRouter key="offline"><ApprovalsPage /></MemoryRouter>));
  expect(mount.textContent).not.toContain('approvals.empty');
  expect(mount.querySelector('[role=alert]')?.textContent).toContain('tasks.retry');
  listPendingApprovals.mockResolvedValueOnce({ items: [] });
  await act(async () => buttonNamed('tasks.retry').click());
  expect(mount.textContent).toContain('approvals.empty');
  expect(mount.querySelector('[role=alert]')).toBeNull();
});

it('审批前可核对目标文件，提交期间不能重复操作', async () => {
  expect(reasonBox()).toBeTruthy();
  expect(mount.textContent).toContain('a.md');
  let finish!: (r: { success: boolean }) => void;
  resolveApproval.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  await act(async () => buttonNamed('approvals.approve').click());
  expect(resolveApproval).toHaveBeenCalledTimes(1);
  expect(buttonNamed('approvals.deny').disabled).toBe(true);
  expect(buttonNamed('approvals.approve').disabled).toBe(true);
  await act(async () => finish({ success: true }));
});

it('写了理由再点拒绝 → 理由随请求发出去', async () => {
  expect(reasonBox()).toBeTruthy(); // 前提：卡片上有理由框
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(reasonBox(), '先别动这个文件');
    reasonBox().dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => buttonNamed('approvals.deny').click());
  expect(resolveApproval).toHaveBeenCalledTimes(1);
  expect(resolveApproval).toHaveBeenCalledWith('r1', 'ap1', false, undefined, '先别动这个文件');
});

it('没写理由直接拒绝 → 不带理由；批准不带理由', async () => {
  await act(async () => buttonNamed('approvals.deny').click());
  expect(resolveApproval).toHaveBeenCalledTimes(1);
  expect(resolveApproval.mock.calls[0].slice(0, 4)).toEqual(['r1', 'ap1', false, undefined]);
  expect(resolveApproval.mock.calls[0][4]).toBeFalsy(); // 没写就是没有（空串或 undefined 都算）
  await act(async () => buttonNamed('approvals.approve').click());
  expect(resolveApproval).toHaveBeenLastCalledWith('r1', 'ap1', true, undefined, undefined);
});
