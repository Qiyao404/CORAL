// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { EvolutionProposals } from '../../components/EvolutionProposals';

/**
 * 提议"过期"的提示（2026-12-25）：经验条目带着起草时那一版技能的指纹，技能后来改了就对不上（服务端标 experienceStale）。
 * 卡片上标出来；改动说明里写明白——草案是对着旧版写的，采纳会用草案整份替换现在的版本。
 * 没标过期的、不知道的（老提议没有指纹）都不显示，不拿"可能过期"吓人。
 */

const { getEvolutionProposals, getEvolutionProposalExplanation, decideEvolutionProposal } = vi.hoisted(() => ({
  getEvolutionProposals: vi.fn(),
  getEvolutionProposalExplanation: vi.fn(),
  decideEvolutionProposal: vi.fn(),
}));
vi.mock('../../api/client', () => ({ api: { getEvolutionProposals, getEvolutionProposalExplanation, decideEvolutionProposal } }));
vi.mock('../../i18n', () => ({ useI18n: () => ({ t: (key: string, params?: Record<string, any>) => (params ? `${key} ${Object.values(params).join(',')}` : key) }) }));

const EXPERIENCE = { cue: '在提供公开 API 的平台上做计数', lesson: '优先调平台 API', evidence: '手动翻页被门禁打回', confidence: 0.7, skillFingerprint: 'a'.repeat(64) };
const PROPOSALS = [
  { id: 'p1', kind: 'skill_revision', runId: 'r', skillName: 'alpha', rationale: '改成首选', content: 'x', status: 'pending', createdAt: '2026-12-21T00:00:00Z', experience: EXPERIENCE, experienceStale: true },
  { id: 'p2', kind: 'skill_revision', runId: 'r', skillName: 'beta', rationale: '只改说明文字', content: 'y', status: 'pending', createdAt: '2026-12-21T00:00:01Z', experience: EXPERIENCE, experienceStale: false },
  { id: 'p3', kind: 'skill_new', runId: 'r', skillName: 'gamma', rationale: '新技能草案', content: 'z', status: 'pending', createdAt: '2026-12-21T00:00:03Z' },
];
const EXPLAIN = {
  kind: 'skill_revision', modelVisible: true,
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
  getEvolutionProposals.mockResolvedValue({ items: PROPOSALS, pending: 3 });
  getEvolutionProposalExplanation.mockImplementation(async (id: string) => ({ explanation: { ...EXPLAIN, kind: id === 'p3' ? 'skill_new' : 'skill_revision', skillName: id } }));
  decideEvolutionProposal.mockResolvedValue({ ok: true, message: 'ok' });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  mount = document.body.appendChild(document.createElement('div'));
  root = createRoot(mount);
  await act(async () => root.render(<MemoryRouter><EvolutionProposals kinds={['skill_revision', 'skill_new']} /></MemoryRouter>));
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
const buttonNamed = (label: string, scope: ParentNode = mount) => [...scope.querySelectorAll('button')].find(b => b.textContent?.trim() === label)!;
const click = async (el: Element) => { await act(async () => (el as HTMLElement).click()); await flush(); };
const cardOf = (text: string) => [...mount.querySelectorAll('div')].find(d => d.className.includes('p-3 rounded-lg') && d.textContent?.includes(text))!;
const dialogText = () => mount.querySelector('.fixed.inset-0')?.textContent ?? '';

it('卡片：过期的那条标出来；没过期 / 不知道的不标', () => {
  expect(cardOf('alpha').querySelector('[data-testid="evo-stale-p1"]')?.textContent).toContain('evo.stale');
  expect(cardOf('beta').querySelector('[data-testid="evo-stale-p2"]')).toBeNull();
  expect(cardOf('gamma').querySelector('[data-testid="evo-stale-p3"]')).toBeNull();
  expect(mount.textContent).not.toContain('evo.staleDetail');
});

it('改动说明：过期的那条在开头写明白（对着旧版写的、采纳会整份替换）；没过期的那条没有这段', async () => {
  await click(buttonNamed('evo.review', cardOf('alpha')));
  expect(dialogText()).toContain('evo.staleDetail alpha');
  await click(buttonNamed('evo.explain.close'));

  await click(buttonNamed('evo.review', cardOf('beta')));
  expect(dialogText()).not.toContain('evo.staleDetail');
  expect(buttonNamed('evo.explain.confirm').disabled).toBe(false); // 只提示，不拦
});
