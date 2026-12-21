// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { EvolutionProposals } from '../../components/EvolutionProposals';
import { zh } from '../../i18n/zh';
import { en } from '../../i18n/en';

/**
 * 采纳之前的"改动说明"（2026-12-21）：技能类提议点「看改动说明」打开六点说明，看完点「确认采纳」才落盘；
 * 卡片上先用一句话给出结论（模型看得到的部分变不变）。拒绝照旧一键。
 * 背景：一次"平台推荐、用户接受"的技能修订，用户事后说不清改了什么、会有什么影响。
 */

const { getEvolutionProposals, getEvolutionProposalExplanation, decideEvolutionProposal } = vi.hoisted(() => ({
  getEvolutionProposals: vi.fn(),
  getEvolutionProposalExplanation: vi.fn(),
  decideEvolutionProposal: vi.fn(),
}));
vi.mock('../../api/client', () => ({ api: { getEvolutionProposals, getEvolutionProposalExplanation, decideEvolutionProposal } }));
vi.mock('../../i18n', () => ({ useI18n: () => ({ t: (key: string, params?: Record<string, any>) => (params ? `${key} ${Object.values(params).join(',')}` : key) }) }));

const PROPOSALS = [
  { id: 'p1', kind: 'skill_revision', runId: 'r', skillName: 'alpha', rationale: '改成首选', content: 'x', status: 'pending', createdAt: '2026-12-21T00:00:00Z' },
  { id: 'p2', kind: 'skill_revision', runId: 'r', skillName: 'beta', rationale: '只改说明文字', content: 'y', status: 'pending', createdAt: '2026-12-21T00:00:01Z' },
  { id: 'p3', kind: 'profile_update', runId: 'r', rationale: '画像增补', content: [{ field: 'a', value: 'b' }], status: 'pending', createdAt: '2026-12-21T00:00:02Z' },
  { id: 'p4', kind: 'skill_new', runId: 'r', skillName: 'gamma', rationale: '新技能草案', content: 'z', status: 'pending', createdAt: '2026-12-21T00:00:03Z' },
];
const NEW_SKILL = {
  kind: 'skill_new', skillName: 'gamma', modelVisible: true,
  parts: { description: true, inputSchema: true, effects: true, body: true, version: true },
  before: null,
  after: { version: '1.0.0', description: '新的技能简介', inputSchema: {}, executionMode: 'script' },
  lines: { added: 16, removed: 0 },
  notices: [{ code: 'NEW_SKILL', level: 'info' }, { code: 'MODEL_VISIBLE_CHANGED', level: 'info' }, { code: 'SCRIPT_MISSING', level: 'warn', params: { script: 'scripts/main.mjs' } }],
  rollback: { historyVersions: 0 },
};
const CHANGED = {
  kind: 'skill_revision', skillName: 'alpha', modelVisible: true,
  parts: { description: true, inputSchema: false, effects: false, body: true, version: false },
  before: { version: '1.0.0', description: '旧的简介', inputSchema: {} },
  after: { version: '1.0.0', description: '新的简介', inputSchema: {}, executionMode: 'script' },
  lines: { added: 3, removed: 1 },
  notices: [
    { code: 'MODEL_VISIBLE_CHANGED', level: 'info' },
    { code: 'PARAM_NOT_READ_BY_SCRIPT', level: 'warn', params: { param: 'fetch', script: 'scripts/main.mjs' } },
    { code: 'VERSION_UNCHANGED', level: 'info', params: { version: '1.0.0' } },
  ],
  rollback: { historyVersions: 2 },
};
const UNCHANGED = {
  ...CHANGED, skillName: 'beta', modelVisible: false, before: { version: '1.0.0', description: '同一个简介', inputSchema: {} }, after: { version: '1.0.0', description: '同一个简介', inputSchema: {}, executionMode: 'script' },
  parts: { description: false, inputSchema: false, effects: false, body: true, version: false },
  notices: [{ code: 'MODEL_VISIBLE_UNCHANGED', level: 'info' }],
};

let mount: HTMLDivElement;
let root: Root;
beforeEach(async () => {
  vi.clearAllMocks();
  getEvolutionProposals.mockResolvedValue({ items: PROPOSALS, pending: 3 });
  getEvolutionProposalExplanation.mockImplementation(async (id: string) => ({ explanation: id === 'p1' ? CHANGED : id === 'p4' ? NEW_SKILL : UNCHANGED }));
  decideEvolutionProposal.mockResolvedValue({ ok: true, message: '技能 alpha 已更新并热加载' });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  mount = document.body.appendChild(document.createElement('div'));
  root = createRoot(mount);
  await act(async () => root.render(<MemoryRouter><EvolutionProposals kinds={['skill_revision', 'skill_new', 'profile_update']} /></MemoryRouter>));
  await flush();
});
afterEach(async () => {
  await act(async () => root.unmount());
  mount.remove();
  vi.unstubAllGlobals();
});

/** 等界面把列表与改动说明都取回来 */
async function flush() {
  for (let i = 0; i < 6; i++) await act(async () => { await new Promise(r => setTimeout(r, 0)); });
}
const buttonNamed = (label: string, scope: ParentNode = mount) => [...scope.querySelectorAll('button')].find(b => b.textContent?.trim() === label)!;
const buttonLabels = (scope: ParentNode) => [...scope.querySelectorAll('button')].map(b => b.textContent?.trim());
/** 一条提议的卡片（按卡片里出现的文字找：技能名，或画像类的标题键） */
const cardOf = (text: string) => [...mount.querySelectorAll('div')].find(d => d.className.includes('p-3 rounded-lg') && d.textContent?.includes(text))!;
const click = async (el: Element) => { await act(async () => (el as HTMLElement).click()); await flush(); };
const dialogText = () => mount.querySelector('.fixed.inset-0')?.textContent ?? '';
/** 卸掉重挂：组件才会重新去取列表与改动说明 */
const remount = async (kinds: string[]) => {
  await act(async () => root.unmount());
  mount.remove();
  mount = document.body.appendChild(document.createElement('div'));
  root = createRoot(mount);
  await act(async () => root.render(<MemoryRouter><EvolutionProposals kinds={kinds as any} /></MemoryRouter>));
  await flush();
};

it('前提：四条提议都在，改动说明按条取回（技能类三条各取一次；画像增补类没有改动说明）', () => {
  expect(cardOf('alpha')).toBeTruthy();
  expect(cardOf('beta')).toBeTruthy();
  expect(cardOf('gamma')).toBeTruthy();
  expect(cardOf('evo.kindProfile')).toBeTruthy();
  expect(getEvolutionProposalExplanation).toHaveBeenCalledTimes(3);
});

it('新技能草案：卡片标「新增技能」；说明里各项标"新增"、脚本标"缺失"，没有空的"现在"框', async () => {
  expect(mount.querySelector('[data-testid="evo-verdict-p4"]')?.textContent).toContain('evo.verdict.new');
  await click(buttonNamed('evo.review', cardOf('gamma')));
  const text = dialogText();
  expect(text).toContain('evo.explain.new');
  expect(text).toContain('evo.explain.missing');
  expect(text).toContain('evo.explain.notice.SCRIPT_MISSING scripts/main.mjs');
  expect(text).toContain('evo.explain.rollbackNew');
  expect(text).not.toContain('evo.explain.before');
  expect(text).not.toContain('evo.explain.changed ');   // 修订才说"变了"
});

it('卡片上先给结论：p1「模型看得到的部分会变」并标出 1 项要注意；p2「不变」', () => {
  expect(mount.querySelector('[data-testid="evo-verdict-p1"]')?.textContent).toContain('evo.verdict.changed');
  expect(mount.querySelector('[data-testid="evo-verdict-p1"]')?.textContent).toContain('evo.warnCount 1');
  expect(mount.querySelector('[data-testid="evo-verdict-p2"]')?.textContent).toContain('evo.verdict.unchanged');
  expect(mount.querySelector('[data-testid="evo-verdict-p2"]')?.textContent).not.toContain('evo.warnCount');
});

it('技能类提议的卡片上没有直接生效的「接受」：只有「查看草案全文」「看改动说明」「拒绝」', () => {
  expect(buttonLabels(cardOf('alpha'))).toEqual(['evo.expand', 'evo.review', 'evo.reject']);
  // 画像增补类不在这次范围内：照旧一键「接受」
  expect(buttonLabels(cardOf('evo.kindProfile'))).toContain('evo.accept');
});

it('点「看改动说明」→ 弹出六点说明；这时还没有采纳', async () => {
  await click(buttonNamed('evo.review', cardOf('alpha')));
  const text = dialogText();
  for (const s of ['s1', 's2', 's3', 's4', 's5', 's6']) expect(text).toContain(`evo.explain.${s}`);
  expect(text).toContain('改成首选');                       // ② 模型写的理由
  expect(text).toContain('evo.explain.byModel');            //    并标明"未经核实"
  expect(text).toContain('旧的简介');                       // ① 简变了 → 新旧并排
  expect(text).toContain('新的简介');
  expect(text).toContain('evo.explain.notice.PARAM_NOT_READ_BY_SCRIPT fetch,scripts/main.mjs');   // ④ 风险点名
  expect(text).toContain('evo.explain.rollback 2');          // ⑤ 现有几版留底
  expect(text).toContain('evo.explain.s6.text');             // ⑥ 要不要确认
  expect(decideEvolutionProposal).not.toHaveBeenCalled();
});

it('点「确认采纳」才真正采纳（accept = true），说明关掉，列表重新拉取', async () => {
  await click(buttonNamed('evo.review'));
  await click(buttonNamed('evo.explain.confirm'));
  expect(decideEvolutionProposal).toHaveBeenCalledTimes(1);
  expect(decideEvolutionProposal).toHaveBeenCalledWith('p1', true);
  expect(mount.querySelector('.fixed.inset-0')).toBeNull();
  expect(getEvolutionProposals).toHaveBeenCalledTimes(2);
});

it('「拒绝」照旧一键：直接裁决，不弹说明', async () => {
  await click(buttonNamed('evo.reject', cardOf('alpha')));
  expect(decideEvolutionProposal).toHaveBeenCalledWith('p1', false);
  expect(mount.querySelector('.fixed.inset-0')).toBeNull();
});

it('「再想想」关掉说明，什么都不做', async () => {
  await click(buttonNamed('evo.review', cardOf('alpha')));
  await click(buttonNamed('evo.explain.close'));
  expect(mount.querySelector('.fixed.inset-0')).toBeNull();
  expect(decideEvolutionProposal).not.toHaveBeenCalled();
});

it('改动说明取不到：卡片上如实显示原因；打开后「确认采纳」不可用，可以重试', async () => {
  getEvolutionProposalExplanation.mockRejectedValueOnce(new Error('接口 500'));
  await remount(['skill_revision']);   // 卸掉重挂才会重新取：alpha 这次失败，beta 照常
  expect(mount.querySelector('[data-testid="evo-verdict-p1"]')?.textContent).toContain('evo.explain.failed 接口 500');
  await click(buttonNamed('evo.review', cardOf('alpha')));
  expect(buttonNamed('evo.explain.confirm').disabled).toBe(true);
  const callsBefore = getEvolutionProposalExplanation.mock.calls.length;
  await click(buttonNamed('evo.explain.retry'));
  expect(getEvolutionProposalExplanation.mock.calls.length).toBe(callsBefore + 1);
  expect(buttonNamed('evo.explain.confirm').disabled).toBe(false);   // 重试取到了 → 可以确认
  expect(mount.textContent).not.toContain('evo.explain.failed');
});

it('「确认采纳」被拒（比如去掉了安全声明）：说明不关，原因留在眼前', async () => {
  decideEvolutionProposal.mockRejectedValueOnce(new Error('技能 "alpha" 的清单声明过 brings_external_content，这次保存没有带上'));
  await click(buttonNamed('evo.review', cardOf('alpha')));
  await click(buttonNamed('evo.explain.confirm'));
  expect(dialogText()).toContain('这次保存没有带上');
  expect(dialogText()).toContain('evo.explain.s6.text');   // 六点说明还在
});

it('最后一条处理完之后，结果提示不会跟着卡片一起消失', async () => {
  getEvolutionProposals.mockResolvedValue({ items: [], pending: 0 });
  await click(buttonNamed('evo.reject', cardOf('alpha')));
  expect(mount.textContent).toContain('技能 alpha 已更新并热加载');
  expect(mount.querySelector('[data-testid="evo-verdict-p1"]')).toBeNull();
});

it('画像增补类不受影响：仍然是「接受」一键裁决；它自己不取改动说明', async () => {
  await click(buttonNamed('evo.accept', cardOf('evo.kindProfile')));
  expect(decideEvolutionProposal).toHaveBeenCalledWith('p3', true);
  expect(mount.querySelector('.fixed.inset-0')).toBeNull();
  // 裁决之后列表会重新拉取（技能类那两条还在，所以它们的说明会再取一次）——但画像类这条从头到尾没取过
  expect(getEvolutionProposalExplanation.mock.calls.some(c => c[0] === 'p3')).toBe(false);
});

it('中英文字典：每一种说明都有文字（不会把键名原样显示给用户）', () => {
  const codes = [
    'NEW_SKILL', 'DRAFT_INVALID', 'MODEL_VISIBLE_CHANGED', 'MODEL_VISIBLE_UNCHANGED', 'BODY_IS_THE_INSTRUCTION',
    'PARAM_ADDED', 'PARAM_REMOVED', 'PARAM_NOT_READ_BY_SCRIPT', 'EFFECT_ADDED', 'EFFECT_REMOVED',
    'DESCRIPTION_TOO_LONG', 'SCRIPT_ENTRY_CHANGED', 'SCRIPT_MISSING', 'VERSION_UNCHANGED',
  ];
  for (const code of codes) {
    expect(zh[`evo.explain.notice.${code}`], code).toBeTruthy();
    expect(en[`evo.explain.notice.${code}`], code).toBeTruthy();
  }
  for (const effect of ['accepts_code', 'sandboxed', 'brings_external_content']) {
    expect(zh[`evo.explain.effect.${effect}`], effect).toBeTruthy();
    expect(en[`evo.explain.effect.${effect}`], effect).toBeTruthy();
  }
});
