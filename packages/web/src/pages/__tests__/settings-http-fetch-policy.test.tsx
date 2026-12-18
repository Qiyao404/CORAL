// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import SettingsPage from '../SettingsPage';
import { ThemeProvider } from '../../contexts/ThemeContext';

/**
 * 设置页"联网访问"（2026-12-17）：模型的联网工具默认不访问本机 / 内网地址，
 * 用户可以 ① 整类放开（总开关）② 按主机加白名单。卡片自成一块，自己取数自己存。
 */

const { getHttpFetchPolicy, saveHttpFetchPolicy } = vi.hoisted(() => ({ getHttpFetchPolicy: vi.fn(), saveHttpFetchPolicy: vi.fn() }));

vi.mock('../../api/client', () => {
  const generic = async () => ({ items: [], proposals: [], profiles: [], settings: {}, effective: {}, usage: [] });
  const special: Record<string, unknown> = {
    getHttpFetchPolicy,
    saveHttpFetchPolicy,
    getMemory: async () => ({ content: '# 内容' }),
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

const card = () => {
  const heading = [...mount.querySelectorAll('h2')].find(h => h.textContent?.includes('settings.outbound.title'));
  if (!heading?.parentElement) throw new Error('没找到"联网访问"卡片');
  return heading.parentElement;
};
const checkbox = () => card().querySelector('input[type=checkbox]') as HTMLInputElement;
const textarea = () => card().querySelector('textarea') as HTMLTextAreaElement;
const saveButton = () => [...card().querySelectorAll('button')].find(b => b.textContent?.trim() === 'settings.outbound.save')!;
const click = async (el: Element) => { await act(async () => { el.dispatchEvent(new MouseEvent('click', { bubbles: true })); }); };
const flush = async () => { await act(async () => { await new Promise(r => setTimeout(r, 0)); }); };
const type = async (el: HTMLTextAreaElement, value: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
};

beforeEach(async () => {
  vi.clearAllMocks();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  getHttpFetchPolicy.mockResolvedValue({ allowPrivate: false, allowedHosts: [] });
  saveHttpFetchPolicy.mockImplementation(async (patch: { allowPrivate?: boolean; allowedHosts?: string[] }) => ({ allowPrivate: false, allowedHosts: [], ...patch }));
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

describe('设置页 · 联网访问', () => {
  it('默认：总开关关闭、白名单为空——显示的是接口返回的值', async () => {
    getHttpFetchPolicy.mockResolvedValue({ allowPrivate: false, allowedHosts: [] });
    // 前提：卡片确实取过数
    expect(getHttpFetchPolicy).toHaveBeenCalled();
    expect(checkbox().checked).toBe(false);
    expect(textarea().value).toBe('');
    expect(checkbox().disabled).toBe(false);
  });

  it('已有白名单时按行显示；总开关已打开时勾选框是选中状态', async () => {
    await act(async () => root.unmount());
    getHttpFetchPolicy.mockResolvedValue({ allowPrivate: true, allowedHosts: ['localhost:11434', 'nas.local'] });
    root = createRoot(mount);
    await act(async () => root.render(<MemoryRouter><ThemeProvider><SettingsPage /></ThemeProvider></MemoryRouter>));
    await flush();
    expect(checkbox().checked).toBe(true);
    expect(textarea().value).toBe('localhost:11434\nnas.local');
  });

  it('勾选总开关 → 以 allowPrivate=true 调保存接口', async () => {
    await click(checkbox());
    await flush();
    expect(saveHttpFetchPolicy).toHaveBeenCalledTimes(1);
    expect(saveHttpFetchPolicy).toHaveBeenCalledWith({ allowPrivate: true });
    expect(mount.textContent).toContain('settings.outbound.saved');
  });

  it('填白名单点保存 → 按行拆开、去空白、丢空行', async () => {
    await type(textarea(), '  localhost:11434  \n\nnas.local:5000\n');
    await click(saveButton());
    await flush();
    expect(saveHttpFetchPolicy).toHaveBeenCalledTimes(1);
    expect(saveHttpFetchPolicy).toHaveBeenCalledWith({ allowedHosts: ['localhost:11434', 'nas.local:5000'] });
  });

  it('保存后文本框换成接口规范化后的结果（不合法的条目被服务端丢掉）', async () => {
    saveHttpFetchPolicy.mockImplementation(async () => ({ allowPrivate: false, allowedHosts: ['localhost:11434'] }));
    await type(textarea(), 'localhost:11434\nhttp://bad\n');
    await click(saveButton());
    await flush();
    expect(textarea().value).toBe('localhost:11434');
    expect(mount.textContent).toContain('settings.outbound.saved');
  });

  it('清空白名单后保存 → 传空数组（不是不传）', async () => {
    await type(textarea(), '   ');
    await click(saveButton());
    await flush();
    expect(saveHttpFetchPolicy).toHaveBeenCalledWith({ allowedHosts: [] });
  });

  it('保存失败 → 显示错误，不显示"已保存"', async () => {
    saveHttpFetchPolicy.mockRejectedValue(new Error('保存炸了'));
    await click(checkbox());
    await flush();
    expect(mount.textContent).toContain('保存炸了');
    expect(mount.textContent).not.toContain('settings.outbound.saved');
  });

  it('取数失败 → 显示错误、开关保持不可用（不拿默认值冒充用户设置）', async () => {
    await act(async () => root.unmount());
    getHttpFetchPolicy.mockRejectedValue(new Error('取数炸了'));
    root = createRoot(mount);
    await act(async () => root.render(<MemoryRouter><ThemeProvider><SettingsPage /></ThemeProvider></MemoryRouter>));
    await flush();
    expect(mount.textContent).toContain('取数炸了');
    expect(checkbox().disabled).toBe(true);
  });
});
