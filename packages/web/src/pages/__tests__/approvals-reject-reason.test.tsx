// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import ApprovalsPage from '../ApprovalsPage';

/** 审批中心（跨 run 的待审批列表）：拒绝时留的说明随请求发出去（"拒绝并说明"，2026-12-18） */

const { resolveApproval } = vi.hoisted(() => ({ resolveApproval: vi.fn(async (..._args: any[]) => ({ success: true })) }));
vi.mock('../../api/client', () => ({
  api: {
    listPendingApprovals: async () => ({ items: [
      { runId: 'r1', approvalId: 'ap1', kind: 'tool', tool: 'fs_write', input: { path: 'a.md' }, goal: '写个报告' },
    ] }),
    resolveApproval,
  },
}));
vi.mock('../../i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));

let mount: HTMLDivElement;
let root: Root;
beforeEach(async () => {
  resolveApproval.mockClear();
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
