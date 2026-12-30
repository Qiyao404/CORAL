// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import SettingsPage from '../SettingsPage';
import { ThemeProvider } from '../../contexts/ThemeContext';

/**
 * 设置页"记忆合并"先预演、再落盘（C7，2026-12-30）。
 * 点合并 → 调模型出合并稿并拿到预演报告：没过预演 → 不落盘、说明原因；有要提醒的 → 用户看过再决定；
 * 落盘时带的是预演看过的那一稿（否则模型会再写一份，未必一样）。
 */

const { listMemory, previewMemoryMerge, mergeMemory, getMemory } = vi.hoisted(() => ({ listMemory: vi.fn(), previewMemoryMerge: vi.fn(), mergeMemory: vi.fn(), getMemory: vi.fn() }));
const twoFiles = {
  items: [{ name: 'a.md', size: 12, modifiedAt: '2026-12-03T00:00:00.000Z' }, { name: 'b.md', size: 12, modifiedAt: '2026-12-03T00:00:00.000Z' }],
  usage: [],
  entities: { enabled: true, active: false, threshold: 8, entityCount: 0 },
};
const okPreview = { merged: '# 合并稿', preview: { verdict: 'ok', problems: [], warnings: [], vanished: [] } };

vi.mock('../../api/client', () => {
  const generic = async () => ({ items: [], proposals: [], profiles: [], settings: {}, effective: {}, usage: [] });
  const special: Record<string, unknown> = {
    listMemory, previewMemoryMerge, mergeMemory, getMemory,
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
const flush = async (n = 3) => { for (let i = 0; i < n; i++) await act(async () => { await new Promise(r => setTimeout(r, 0)); }); };
/** 勾选列表里的记忆文件（勾选框按文件名找） */
const checkFiles = async () => {
  for (const box of [...mount.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')]) {
    const label = box.closest('label')?.textContent ?? box.parentElement?.textContent ?? '';
    if (label.includes('a.md') || label.includes('b.md')) await click(box);
  }
  await flush(1);
};

beforeEach(async () => {
  vi.clearAllMocks();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('confirm', () => true);
  listMemory.mockResolvedValue(twoFiles);
  previewMemoryMerge.mockResolvedValue(okPreview);
  mergeMemory.mockResolvedValue({ merged: 'a.md', mergedChars: 5, removed: ['b.md'], backupDir: '.history/', preview: okPreview.preview });
  getMemory.mockResolvedValue({ content: '# 合并稿' });
  mount = document.body.appendChild(document.createElement('div'));
  root = createRoot(mount);
  await act(async () => root.render(<MemoryRouter><ThemeProvider><SettingsPage /></ThemeProvider></MemoryRouter>));
  await flush();
  await checkFiles();
});
afterEach(async () => {
  await act(async () => root.unmount());
  mount.remove();
  vi.unstubAllGlobals();
});

describe('设置页 · 记忆合并先预演再落盘', () => {
  it('预演通过 → 落盘时带的就是预演看过的那一稿', async () => {
    expect(button('settings.memory.mergeButton'), '勾了两个文件后合并按钮应可用').toBeTruthy();
    await click(button('settings.memory.mergeButton')!);
    await flush();
    expect(previewMemoryMerge).toHaveBeenCalledTimes(1);
    expect(mergeMemory).toHaveBeenCalledTimes(1);
    expect(mergeMemory.mock.calls[0][2]).toEqual({ merged: '# 合并稿' });
    expect(mount.textContent).toContain('settings.memory.mergeDone');
  });

  it('预演没过 → 不落盘，说明原因', async () => {
    previewMemoryMerge.mockResolvedValue({ merged: '太短', preview: { verdict: 'reject', problems: ['合并结果疑似丢内容（长度异常）'], warnings: [], vanished: [] } });
    await click(button('settings.memory.mergeButton')!);
    await flush();
    expect(mergeMemory).not.toHaveBeenCalled();
    expect(mount.textContent).toContain('settings.memory.mergePreviewReject');
  });

  it('预演有提醒 → 先问用户；用户点取消 → 不落盘', async () => {
    const prompts: string[] = [];
    vi.stubGlobal('confirm', (msg: string) => { prompts.push(msg); return prompts.length < 2; });
    previewMemoryMerge.mockResolvedValue({ merged: '# 合并稿', preview: { verdict: 'warn', problems: [], warnings: ['有 1 行原文在合并体里整个消失：「抓取网页前先看 robots」'], vanished: ['抓取网页前先看 robots'] } });
    await click(button('settings.memory.mergeButton')!);
    await flush();
    expect(prompts).toHaveLength(2); // 第一次：确认合并；第二次：预演有提醒
    expect(prompts[1]).toContain('settings.memory.mergePreviewWarn');
    expect(mergeMemory).not.toHaveBeenCalled();
  });
});
