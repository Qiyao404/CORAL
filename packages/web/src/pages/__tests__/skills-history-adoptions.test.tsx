// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import SkillsPage from '../SkillsPage';
import { api } from '../../api/client';
import { zh } from '../../i18n/zh.skills';

/**
 * 版本历史里的"采纳记录"（2026-12-25）：采纳一份技能提议时填的理由，和采纳后的那一版绑在一起。
 * 历史弹窗顶部列出——修订写明"从哪版到哪版"，新建写明"新建"；没填理由的如实写"没填"。
 * 以前这里只有"旧版备份"，看不出当时为什么改。
 */

const ADOPTIONS = [
  { skillName: 'alpha', kind: 'skill_revision', proposalId: 'evo_2', runId: 'run-2', decidedAt: '2026-12-25T10:00:00.000Z', reason: '两次超时都出在同一步，改法对得上', version: '1.2.0', contentHash: 'b'.repeat(64), previousVersion: '1.1.0', backupFile: '2026-12-25T10-00-00-000Z.md' },
  { skillName: 'alpha', kind: 'skill_revision', proposalId: 'evo_1', runId: 'run-1', decidedAt: '2026-12-20T10:00:00.000Z', reason: '', version: '1.1.0', contentHash: 'a'.repeat(64), previousVersion: '1.0.0', backupFile: '2026-12-20T10-00-00-000Z.md' },
  { skillName: 'beta', kind: 'skill_new', proposalId: 'evo_3', runId: 'run-3', decidedAt: '2026-12-21T10:00:00.000Z', reason: '这套排查顺序这周用了三次', version: '2.3.0', contentHash: 'c'.repeat(64), previousVersion: null, backupFile: null },
];
const SKILL_MD = '---\nname: alpha\nversion: "1.2.0"\ndescription: 测试技能\nexecution_mode: llm_only\n---\n\n# alpha\n\n正文\n';
const { getSkillHistory } = vi.hoisted(() => ({ getSkillHistory: vi.fn() }));
vi.mock('../../api/client', () => {
  const listSkills = vi.fn(async () => ({ items: [{ name: 'alpha', version: '1.2.0', description: '测试技能', domain: 'general', status: 'stable', source: 'user', tags: [], executionMode: 'llm_only' }] }));
  return { api: new Proxy({ listSkills, getSkillHistory }, { get: (target, prop) => (prop in target ? target[prop as keyof typeof target] : vi.fn(async () => ({ items: [] }))) }) };
});
vi.mock('../../i18n', () => ({ useI18n: () => ({ t: (key: string, params?: Record<string, any>) => (params ? `${key} ${Object.values(params).join(',')}` : zh[key] && (key.startsWith('skills.label.') || key.startsWith('skills.summary.')) ? zh[key] : key) }) }));

let mount: HTMLDivElement;
let root: Root;
beforeEach(async () => {
  vi.clearAllMocks();
  getSkillHistory.mockImplementation(async (name: string) => ({
    skill: name, currentChars: SKILL_MD.length,
    versions: [{ file: '2026-12-25T10-00-00-000Z.md', mtime: '2026-12-25T10:00:00.000Z', content: '旧版', diff: '- 旧\n+ 新', origin: 'evolution' }],
    adoptions: ADOPTIONS.filter(a => a.skillName === name),
  }));
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  mount = document.body.appendChild(document.createElement('div'));
  root = createRoot(mount);
  await act(async () => root.render(<MemoryRouter><SkillsPage /></MemoryRouter>));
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
const openHistory = async () => { await click(buttonNamed('skills.history')); expect(mount.querySelector('.fixed.inset-0')).toBeTruthy(); };
const adoptionsBox = () => mount.querySelector('[data-testid="skills-adoptions"]');

it('技能按日常名称和原始标识都能找到，未知的个人技能保留自己的名字', async () => {
  vi.mocked(api.listSkills).mockResolvedValueOnce({ items: [
    { name: 'meeting-notes', description: '整理记录', domain: 'productivity', source: 'builtin', status: 'stable' },
    { name: 'personal-notes', description: '自定义笔记', domain: 'notes', source: 'user', status: 'stable' },
  ] } as any);
  await act(async () => root.render(<MemoryRouter key="titles"><SkillsPage /></MemoryRouter>));
  await flush();
  expect([...mount.querySelectorAll('h3')].map(h => h.textContent)).toEqual(['会议纪要', 'personal-notes']);
  const input = mount.querySelector<HTMLInputElement>('[type=search]')!;
  for (const q of ['会议纪要', 'meeting-notes']) {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, q);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(mount.querySelectorAll('.skill-row')).toHaveLength(1);
    expect(mount.querySelector('.skill-start')?.getAttribute('href')).toBe('/chat?new=1&skill=meeting-notes');
  }
});

it('技能首页按用途说明并支持搜索，管理里保留原描述，同名的个人技能沿用自己的原文', async () => {
  const skill = { name: 'meeting-notes', description: '整理记录的原始建议', status: 'stable' };
  const show = async (source: string) => {
    vi.mocked(api.listSkills).mockResolvedValueOnce({ items: [{ ...skill, source }] } as any);
    await act(async () => root.render(<MemoryRouter key={source}><SkillsPage /></MemoryRouter>));
    await flush();
  };
  await show('builtin');
  expect(mount.querySelector('article details p')?.textContent).toBe(skill.description);
  expect(mount.querySelector('article p')?.textContent).toContain('决议');
  const input = mount.querySelector<HTMLInputElement>('[type=search]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '决议');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(mount.querySelector('.skill-start')?.getAttribute('href')).toBe('/chat?new=1&skill=meeting-notes');
  await show('user');
  expect(mount.querySelector('article p')?.textContent).toBe(skill.description);
});

it('技能可以按描述过滤，并带着已选技能前往新对话', async () => {
  expect(mount.textContent).toContain('测试技能');
  const input = mount.querySelector('input[type=search]')!;
  const type = async (value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await type('另一个技能');
  expect(mount.textContent).not.toContain('测试技能');
  expect(mount.textContent).toContain('skills.noMatches');
  await type('测试');
  expect(mount.querySelector('a[href="/chat?new=1&skill=alpha"]')?.textContent).toContain('skills.useInChat');
});

it('历史弹窗顶部列出这个技能的采纳记录：新的在前；修订写明版本号，新建写明新建', async () => {
  await openHistory();
  const rows = [...adoptionsBox()!.querySelectorAll('li')].map(li => li.textContent);
  expect(rows).toHaveLength(2); // beta 的那条不串进来
  expect(rows[0]).toContain('skills.historyAdoption.revision 1.1.0,1.2.0');
  expect(rows[0]).toContain('两次超时都出在同一步，改法对得上');
  expect(rows[1]).toContain('skills.historyAdoption.revision 1.0.0,1.1.0');
});

it('没填理由的记录如实写"没填"，不留空白；新建的记录标"新建"', async () => {
  await openHistory();
  const rows = [...adoptionsBox()!.querySelectorAll('li')].map(li => li.textContent);
  expect(rows[1]).toContain('skills.historyAdoption.noReason');

  // 卸掉重挂：这次历史接口返回 beta 的数据
  getSkillHistory.mockImplementation(async () => ({ skill: 'beta', currentChars: 0, versions: [], adoptions: [ADOPTIONS[2]] }));
  await act(async () => root.unmount());
  mount = document.body.appendChild(document.createElement('div'));
  root = createRoot(mount);
  await act(async () => root.render(<MemoryRouter><SkillsPage /></MemoryRouter>));
  await flush();
  await click(buttonNamed('skills.history'));
  const row = adoptionsBox()!.querySelector('li')!.textContent;
  expect(row).toContain('skills.historyAdoption.new 2.3.0');
  expect(row).toContain('这套排查顺序这周用了三次');
});

it('没有采纳记录（老安装 / 接口没返回这个字段）→ 不显示"采纳记录"这一块，版本列表照常', async () => {
  getSkillHistory.mockImplementation(async () => ({ skill: 'alpha', currentChars: 1, versions: [] }));
  await openHistory();
  expect(adoptionsBox()).toBeNull();
  expect(mount.querySelector('.fixed.inset-0')?.textContent).toContain('skills.historyEmpty');
});
