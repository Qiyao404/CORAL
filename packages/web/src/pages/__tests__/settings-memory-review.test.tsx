// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import SettingsPage from '../SettingsPage';
import { ThemeProvider } from '../../contexts/ThemeContext';

/**
 * 设置页的"已审 / 未审"显示与"标为已审"（2026-12-04）。
 * 模型侧的 memory_review 改成必须人工批准后，人需要一条正式的盖章路径；
 * 同时界面不能把"没有标记的旧文件"显示成"已审"——它只是默认可信，并没有人审过。
 */

const { listMemory, reviewMemory, getMemory } = vi.hoisted(() => ({ listMemory: vi.fn(), reviewMemory: vi.fn(), getMemory: vi.fn() }));
const at = '2026-12-04T00:00:00.000Z';
const threeFiles = {
  items: [
    { name: 'unreviewed.md', size: 12, modifiedAt: at, trust: 'unreviewed', trustMarked: true, source: 'external' },
    { name: 'reviewed.md', size: 12, modifiedAt: at, trust: 'reviewed', trustMarked: true },
    { name: 'legacy.md', size: 12, modifiedAt: at, trust: 'reviewed', trustMarked: false },
  ],
  usage: [],
  entities: { enabled: true, active: false, threshold: 8, entityCount: 0 },
};

vi.mock('../../api/client', () => {
  const generic = async () => ({ items: [], proposals: [], profiles: [], settings: {}, effective: {}, usage: [] });
  const special: Record<string, unknown> = {
    listMemory,
    reviewMemory,
    getMemory,
    getEvolutionProposals: async () => ({ proposals: [] }),
    listLlmConfigs: async () => ({ profiles: [], activeProfileId: null }),
  };
  const api = new Proxy({}, { get: (_t, key: string) => special[key] ?? generic });
  return { api };
});
vi.mock('../../i18n', () => ({
  useI18n: () => ({ t: (key: string) => key }),
  LANGS: [{ id: 'zh', label: '中文' }, { id: 'en', label: 'English' }],
}));

let mount: HTMLDivElement;
let root: Root;
/** 文件名所在的那一行（名称在第一行里，徽标行是它的兄弟节点） */
const rowOf = (name: string) => {
  const label = [...mount.querySelectorAll('span')].find(s => s.textContent?.trim() === name);
  return label!.parentElement!.parentElement!;
};
const click = async (el: Element) => { await act(async () => { el.dispatchEvent(new MouseEvent('click', { bubbles: true })); }); };
const flush = async () => { await act(async () => { await new Promise(r => setTimeout(r, 0)); }); };

beforeEach(async () => {
  vi.clearAllMocks();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('confirm', () => true);
  listMemory.mockResolvedValue(threeFiles);
  reviewMemory.mockResolvedValue({ reviewed: 'unreviewed.md', trust: 'reviewed' });
  getMemory.mockResolvedValue({ content: '# 文件内容' });
  mount = document.body.appendChild(document.createElement('div'));
  root = createRoot(mount);
  await act(async () => root.render(<MemoryRouter><ThemeProvider><SettingsPage /></ThemeProvider></MemoryRouter>));
  await flush();
});
afterEach(async () => {
  await act(async () => root.unmount());
  mount.remove();
  vi.unstubAllGlobals();
});

describe('设置页 · 记忆的已审 / 未审', () => {
  it('徽标如实显示：未审 / 已审 / 外部来源；没有标记的旧文件不冒充"已审"', () => {
    const un = rowOf('unreviewed.md').textContent ?? '';
    expect(un).toContain('settings.memory.unreviewed');
    expect(un).toContain('settings.memory.externalSource');
    expect(un).not.toContain('settings.memory.reviewed');
    const rev = rowOf('reviewed.md').textContent ?? '';
    expect(rev).toContain('settings.memory.reviewed');
    expect(rev).not.toContain('settings.memory.unreviewed');
    const legacy = rowOf('legacy.md').textContent ?? '';
    expect(legacy).not.toContain('settings.memory.reviewed');
    expect(legacy).not.toContain('settings.memory.unreviewed');
  });

  it('"标为已审"按钮：未审的和无标记的文件有，已审的没有', () => {
    expect(rowOf('unreviewed.md').textContent).toContain('settings.memory.reviewButton');
    expect(rowOf('legacy.md').textContent).toContain('settings.memory.reviewButton');
    expect(rowOf('reviewed.md').textContent).not.toContain('settings.memory.reviewButton');
  });

  it('点"标为已审" → 确认 → 调接口 → 刷新列表并提示；不会顺带打开这个文件', async () => {
    const btn = [...rowOf('unreviewed.md').querySelectorAll('button')].find(b => b.textContent?.trim() === 'settings.memory.reviewButton')!;
    await click(btn);
    await flush();
    expect(reviewMemory).toHaveBeenCalledTimes(1);
    expect(reviewMemory).toHaveBeenCalledWith('unreviewed.md');
    expect(listMemory).toHaveBeenCalledTimes(2);
    expect(mount.textContent).toContain('settings.memory.reviewDone');
    expect(getMemory).not.toHaveBeenCalled();
  });

  it('确认框点取消 → 不调接口', async () => {
    vi.stubGlobal('confirm', () => false);
    const btn = [...rowOf('unreviewed.md').querySelectorAll('button')].find(b => b.textContent?.trim() === 'settings.memory.reviewButton')!;
    await click(btn);
    await flush();
    expect(reviewMemory).not.toHaveBeenCalled();
  });
});
