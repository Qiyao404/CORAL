// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { EvolutionProposals } from '../../components/EvolutionProposals';

/**
 * 采纳技能提议时可以填一句理由（2026-12-25）：改动说明里的「确认采纳」旁边多一个可留空的框。
 * 填了 → 理由随请求发出去（服务端记在提议上，并和采纳后的那一版技能绑在一起）；
 * 没填 / 只打了空格 → 请求的形状和从前一样（不带 reason），老路径一个字节不变。
 */

const { getEvolutionProposals, getEvolutionProposalExplanation, decideEvolutionProposal } = vi.hoisted(() => ({
  getEvolutionProposals: vi.fn(),
  getEvolutionProposalExplanation: vi.fn(),
  decideEvolutionProposal: vi.fn(),
}));
vi.mock('../../api/client', () => ({ api: { getEvolutionProposals, getEvolutionProposalExplanation, decideEvolutionProposal } }));
vi.mock('../../i18n', () => ({ useI18n: () => ({ t: (key: string, params?: Record<string, any>) => (params ? `${key} ${Object.values(params).join(',')}` : key) }) }));

const PROPOSAL = { id: 'p1', kind: 'skill_revision', runId: 'r', skillName: 'alpha', rationale: '改成首选', content: 'x', status: 'pending', createdAt: '2026-12-21T00:00:00Z' };
const CHANGED = {
  kind: 'skill_revision', skillName: 'alpha', modelVisible: true,
  parts: { description: true, inputSchema: false, effects: false, body: true, version: false },
  before: { version: '1.0.0', description: '旧的简介', inputSchema: {} },
  after: { version: '1.1.0', description: '新的简介', inputSchema: {}, executionMode: 'llm_only' },
  lines: { added: 3, removed: 1 },
  notices: [{ code: 'MODEL_VISIBLE_CHANGED', level: 'info' }],
  rollback: { historyVersions: 2 },
};

let mount: HTMLDivElement;
let root: Root;
beforeEach(async () => {
  vi.clearAllMocks();
  getEvolutionProposals.mockResolvedValue({ items: [PROPOSAL], pending: 1 });
  getEvolutionProposalExplanation.mockResolvedValue({ explanation: CHANGED });
  decideEvolutionProposal.mockResolvedValue({ ok: true, message: '技能 alpha 已更新并热加载' });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  mount = document.body.appendChild(document.createElement('div'));
  root = createRoot(mount);
  await act(async () => root.render(<MemoryRouter><EvolutionProposals kinds={['skill_revision']} /></MemoryRouter>));
  await flush();
});
afterEach(async () => {
  await act(async () => root.unmount());
  mount.remove();
  vi.unstubAllGlobals();
});
async function flush() {
  for (let i = 0; i < 6; i++) await act(async () => { await new Promise(r => setTimeout(r, 0)); });
}
const buttonNamed = (label: string) => [...mount.querySelectorAll('button')].find(b => b.textContent?.trim() === label)!;
const click = async (el: Element) => { await act(async () => (el as HTMLElement).click()); await flush(); };
const openDialog = async () => { await click(buttonNamed('evo.review')); };
const reasonBox = () => mount.querySelector('[data-testid="evo-reason"]') as HTMLTextAreaElement | null;
const typeReason = async (text: string) => {
  const box = reasonBox()!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box, text);
    box.dispatchEvent(new Event('input', { bubbles: true }));
  });
};

it('改动说明里有一个可留空的"为什么采纳"输入框（最多 500 字）', async () => {
  await openDialog();
  expect(reasonBox()).toBeTruthy();
  expect(reasonBox()!.maxLength).toBe(500);
  expect(reasonBox()!.value).toBe('');
  expect(mount.querySelector('.fixed.inset-0')?.textContent).toContain('evo.reasonLabel');
});

it('填了理由再点「确认采纳」→ 理由随请求发出去（两头空白去掉）', async () => {
  await openDialog();
  await typeReason('  两次超时都出在同一步，改法对得上  ');
  await click(buttonNamed('evo.explain.confirm'));
  expect(decideEvolutionProposal).toHaveBeenCalledTimes(1);
  expect(decideEvolutionProposal).toHaveBeenCalledWith('p1', true, { reason: '两次超时都出在同一步，改法对得上' });
});

it('没填 / 只打了空格 → 请求的形状和从前一样：只有两个参数，不带 reason', async () => {
  await openDialog();
  await click(buttonNamed('evo.explain.confirm'));
  expect(decideEvolutionProposal).toHaveBeenCalledWith('p1', true);
  expect(decideEvolutionProposal.mock.calls[0]).toHaveLength(2);

  vi.clearAllMocks();
  getEvolutionProposals.mockResolvedValue({ items: [PROPOSAL], pending: 1 });
  getEvolutionProposalExplanation.mockResolvedValue({ explanation: CHANGED });
  decideEvolutionProposal.mockResolvedValue({ ok: true, message: 'ok' });
  await act(async () => root.unmount());
  mount = document.body.appendChild(document.createElement('div'));
  root = createRoot(mount);
  await act(async () => root.render(<MemoryRouter><EvolutionProposals kinds={['skill_revision']} /></MemoryRouter>));
  await flush();
  await openDialog();
  await typeReason('   ');
  await click(buttonNamed('evo.explain.confirm'));
  expect(decideEvolutionProposal.mock.calls[0]).toHaveLength(2);
});

it('「确认采纳」被拒时：刚写的理由还在框里，改一改可以直接重试，不用重打', async () => {
  decideEvolutionProposal.mockRejectedValueOnce(new Error('技能已写盘但加载失败'));
  await openDialog();
  await typeReason('照着改动说明核对过了');
  await click(buttonNamed('evo.explain.confirm'));
  expect(reasonBox()?.value).toBe('照着改动说明核对过了');
});

it('「拒绝」照旧一键：不带理由框里的东西', async () => {
  await click(buttonNamed('evo.reject'));
  expect(decideEvolutionProposal).toHaveBeenCalledWith('p1', false);
  expect(decideEvolutionProposal.mock.calls[0]).toHaveLength(2);
});
