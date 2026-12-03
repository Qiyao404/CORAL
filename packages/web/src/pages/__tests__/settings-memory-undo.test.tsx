// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import SettingsPage from '../SettingsPage';
import { ThemeProvider } from '../../contexts/ThemeContext';

/**
 * 设置页"撤销上次合并"（2026-12-03）。
 * 合并区此前只在记忆文件 ≥2 个时显示——两份合并成一份后只剩 1 个，撤销入口会跟着消失；
 * 所以撤销按钮必须不受这个条件限制。
 */

const { listMemory, undoMemoryMerge } = vi.hoisted(() => ({ listMemory: vi.fn(), undoMemoryMerge: vi.fn() }));
const oneFile = {
  items: [{ name: 'merged.md', size: 12, modifiedAt: '2026-12-03T00:00:00.000Z' }],
  usage: [],
  entities: { enabled: true, active: false, threshold: 8, entityCount: 0 },
};

vi.mock('../../api/client', () => {
  const generic = async () => ({ items: [], proposals: [], profiles: [], settings: {}, effective: {}, usage: [] });
  const special: Record<string, unknown> = {
    listMemory,
    undoMemoryMerge,
    getMemory: async () => ({ content: '# 合并后的内容' }),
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
const button = (label: string) => [...mount.querySelectorAll('button')].find(b => b.textContent?.trim() === label);
const click = async (el: Element) => { await act(async () => { el.dispatchEvent(new MouseEvent('click', { bubbles: true })); }); };
const flush = async () => { await act(async () => { await new Promise(r => setTimeout(r, 0)); }); };

beforeEach(async () => {
  vi.clearAllMocks();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('confirm', () => true);
  listMemory.mockResolvedValue(oneFile);
  undoMemoryMerge.mockResolvedValue({ undone: true, target: 'merged.md', restored: ['b.md'], skipped: [] });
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

describe('设置页 · 撤销上次合并', () => {
  it('合并后只剩 1 个记忆文件时，撤销按钮仍然显示（合并按钮按原规则隐藏）', () => {
    expect(button('settings.memory.undoButton')).toBeTruthy();
    expect(button('settings.memory.mergeButton')).toBeFalsy();
  });

  it('点撤销 → 调撤销接口 → 刷新列表并提示结果', async () => {
    await click(button('settings.memory.undoButton')!);
    await flush();
    expect(undoMemoryMerge).toHaveBeenCalledTimes(1);
    expect(listMemory).toHaveBeenCalledTimes(2);
    expect(mount.textContent).toContain('settings.memory.undoDone');
  });

  it('没有可撤销的合并 → 只提示，不刷新列表', async () => {
    undoMemoryMerge.mockResolvedValue({ undone: false });
    await click(button('settings.memory.undoButton')!);
    await flush();
    expect(mount.textContent).toContain('settings.memory.undoNone');
    expect(listMemory).toHaveBeenCalledTimes(1);
  });

  it('确认框点取消 → 不调接口', async () => {
    vi.stubGlobal('confirm', () => false);
    await click(button('settings.memory.undoButton')!);
    await flush();
    expect(undoMemoryMerge).not.toHaveBeenCalled();
  });
});
