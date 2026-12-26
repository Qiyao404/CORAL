// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import SettingsPage from '../SettingsPage';
import { ThemeProvider } from '../../contexts/ThemeContext';

/**
 * 设置页 · 平台配置卡片里的进程身份（2026-12-25）：构建（哪一版提交、有没有未提交的改动、什么时候构建的）
 * 与进程（进程号、启动时刻）。数据来自健康接口；老版本的服务没有这些字段 → 这两行不显示。
 */

const { health } = vi.hoisted(() => ({ health: vi.fn() }));

vi.mock('../../api/client', () => {
  const generic = async () => ({ items: [], proposals: [], profiles: [], settings: {}, effective: {}, usage: [] });
  const special: Record<string, unknown> = {
    health,
    getHttpFetchPolicy: async () => ({ allowPrivate: false, allowedHosts: [] }),
    getMemory: async () => ({ content: '# 内容' }),
    getEvolutionProposals: async () => ({ proposals: [] }),
  };
  const api = new Proxy({}, { get: (_t, key: string) => special[key] ?? generic });
  return { api };
});
vi.mock('../../i18n', () => ({
  // 占位符的值也显示出来，才能断言进程号真的渲染了
  useI18n: () => ({ t: (key: string, params?: Record<string, string | number>) => (params ? `${key}:${Object.values(params).join(',')}` : key) }),
  LANGS: [{ id: 'zh', label: '中文' }, { id: 'en', label: 'English' }],
}));

let mount: HTMLDivElement;
let root: Root;

const card = () => {
  const heading = [...mount.querySelectorAll('h2')].find(h => h.textContent?.includes('settings.platform.title'));
  if (!heading?.parentElement) throw new Error('没找到"平台配置"卡片');
  return heading.parentElement;
};
const rowValue = (labelKey: string) => {
  const label = [...card().querySelectorAll('label')].find(l => l.textContent?.trim() === labelKey);
  if (!label?.parentElement) return null;
  return label.parentElement.querySelector('p')?.textContent?.trim() ?? null;
};
const flush = async () => { await act(async () => { await new Promise(r => setTimeout(r, 0)); }); };

beforeEach(async () => {
  vi.clearAllMocks();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  mount = document.body.appendChild(document.createElement('div'));
  root = createRoot(mount);
});
afterEach(async () => {
  await act(async () => root.unmount());
  mount.remove();
  vi.unstubAllGlobals();
});

const render = async () => {
  await act(async () => root.render(<MemoryRouter><ThemeProvider><SettingsPage /></ThemeProvider></MemoryRouter>));
  await flush();
  await flush();
};

describe('设置页 · 平台配置里的进程身份', () => {
  it('健康接口带身份 → 多出"构建"与"进程"两行：短提交号、未提交的改动、进程号', async () => {
    health.mockResolvedValue({
      status: 'healthy', version: '2.8.7',
      pid: 18248, startedAt: new Date(Date.now() - 5000).toISOString(),
      build: { commit: '7f0d10a2bb7532f936f1278310d01946856a568b', dirty: true, builtAt: new Date(Date.now() - 60000).toISOString() },
    });
    await render();
    expect(rowValue('settings.platform.version')).toBe('CORAL v2.8.7');           // 前提：原有的一行照旧
    expect(rowValue('settings.platform.build')).toContain('7f0d10a');
    expect(rowValue('settings.platform.build')).toContain('settings.platform.buildDirty');
    expect(rowValue('settings.platform.process')).toContain('18248');
  });

  it('老版本的服务没有这些字段 → 这两行不显示（不编一个"未知"出来占位）', async () => {
    health.mockResolvedValue({ status: 'healthy', version: '2.8.7' });
    await render();
    expect(rowValue('settings.platform.version')).toBe('CORAL v2.8.7');
    expect(rowValue('settings.platform.build')).toBeNull();
    expect(rowValue('settings.platform.process')).toBeNull();
  });

  it('源码直接运行（没有构建信息）但进程号在 → 构建一行如实写"未知"，进程一行照常', async () => {
    health.mockResolvedValue({ status: 'healthy', version: '2.8.7', pid: 777, startedAt: new Date().toISOString(), build: { commit: null, dirty: null, builtAt: null } });
    await render();
    expect(rowValue('settings.platform.build')).toBe('settings.platform.buildUnknown');
    expect(rowValue('settings.platform.process')).toContain('777');
  });
});
