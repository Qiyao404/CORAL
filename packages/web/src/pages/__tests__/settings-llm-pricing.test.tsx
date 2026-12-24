// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import SettingsPage from '../SettingsPage';
import { ThemeProvider } from '../../contexts/ThemeContext';

/**
 * 设置页 · 模型配置里的"单价"三项（2026-12-23）：输入 / 缓存命中 / 输出，美元 / 百万 token。
 * 填了才估算任务费用；三项都留空 = 不估算（传 null，明确清掉）。
 * 回显要忠实；填了一半（只有输入价、没有输出价）或填了负数 → 不发保存请求，提示怎么说。
 * 这里不出现任何真实部署的地址、模型名或价目。
 */

const { listLlmConfigs, saveLlmConfig } = vi.hoisted(() => ({ listLlmConfigs: vi.fn(), saveLlmConfig: vi.fn() }));

vi.mock('../../api/client', () => {
  const generic = async () => ({ items: [], proposals: [], profiles: [], settings: {}, effective: {}, usage: [] });
  const special: Record<string, unknown> = {
    listLlmConfigs,
    saveLlmConfig,
    getHttpFetchPolicy: async () => ({ allowPrivate: false, allowedHosts: [] }),
    getMemory: async () => ({ content: '# 内容' }),
    getEvolutionProposals: async () => ({ proposals: [] }),
  };
  const api = new Proxy({}, { get: (_t, key: string) => special[key] ?? generic });
  return { api };
});
vi.mock('../../i18n', () => ({
  useI18n: () => ({ t: (key: string) => key }),
  LANGS: [{ id: 'zh', label: '中文' }, { id: 'en', label: 'English' }],
}));

const CLOUD = {
  profileId: 'p-cloud', name: '云端', provider: 'openai-compat', baseUrl: 'https://cloud.test/v1', model: 'cloud-model',
  isActive: true, apiKeyMasked: '********0002', hasApiKey: true,
};
const PRICED = {
  profileId: 'p-priced', name: '填了单价', provider: 'openai-compat', baseUrl: 'https://unit.test/v1', model: 'unit-model',
  isActive: false, apiKeyMasked: '********0001', hasApiKey: true,
  pricing: { input: 2, cachedInput: 0.2, output: 8 },
};

let mount: HTMLDivElement;
let root: Root;

const card = () => {
  const heading = [...mount.querySelectorAll('h2')].find(h => h.textContent?.includes('settings.llm.title'));
  if (!heading?.parentElement) throw new Error('没找到"模型配置"卡片');
  return heading.parentElement;
};
const field = (labelKey: string) => {
  const label = [...card().querySelectorAll('label')].find(l => l.textContent?.trim() === labelKey);
  if (!label?.parentElement) throw new Error(`没找到字段：${labelKey}`);
  const control = label.parentElement.querySelector('input, select, textarea');
  if (!control) throw new Error(`字段 ${labelKey} 下面没有输入控件`);
  return control as HTMLInputElement;
};
const select = (key: string) => field(key) as unknown as HTMLSelectElement;
const saveButton = () => [...card().querySelectorAll('button')].find(b => b.textContent?.trim() === 'settings.llm.save')!;
const messages = () => [...card().querySelectorAll('p.mt-3')].map(p => p.textContent?.trim() ?? '');
const flush = async () => { await act(async () => { await new Promise(r => setTimeout(r, 0)); }); };
const click = async (el: Element) => { await act(async () => { el.dispatchEvent(new MouseEvent('click', { bubbles: true })); }); };
const setNative = async (el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string, proto: any, event: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto.prototype, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event(event, { bubbles: true }));
  });
};
const type = (el: HTMLInputElement, value: string) => setNative(el, value, HTMLInputElement, 'input');
const pick = async (profileId: string) => {
  await setNative(select('settings.llm.savedProfiles'), profileId, HTMLSelectElement, 'change');
  await flush();
};

beforeEach(async () => {
  vi.clearAllMocks();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  listLlmConfigs.mockResolvedValue({ items: [CLOUD, PRICED], activeProfileId: 'p-cloud' });
  saveLlmConfig.mockImplementation(async (payload: Record<string, unknown>) => ({
    items: [{ ...CLOUD, ...(payload.profileId === 'p-cloud' ? payload : {}) }, PRICED], activeProfileId: 'p-cloud',
  }));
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

describe('设置页 · 模型配置：单价（估算任务费用用）', () => {
  it('没填单价的配置 → 三项都是空；填了的 → 三项如实回显', async () => {
    expect(field('settings.llm.name')).toHaveProperty('value', '云端'); // 前提：表单里是这条配置
    expect(field('settings.llm.pricingInput')).toHaveProperty('value', '');
    expect(field('settings.llm.pricingCached')).toHaveProperty('value', '');
    expect(field('settings.llm.pricingOutput')).toHaveProperty('value', '');

    await pick('p-priced');
    expect(field('settings.llm.name')).toHaveProperty('value', '填了单价'); // 前提
    expect(field('settings.llm.pricingInput')).toHaveProperty('value', '2');
    expect(field('settings.llm.pricingCached')).toHaveProperty('value', '0.2');
    expect(field('settings.llm.pricingOutput')).toHaveProperty('value', '8');
  });

  it('填输入价与输出价、缓存价留空 → 传出去的单价不带缓存价（服务端按输入价算缓存命中）', async () => {
    await type(field('settings.llm.pricingInput'), '1.5');
    await type(field('settings.llm.pricingOutput'), '6');
    await click(saveButton());
    await flush();
    expect(saveLlmConfig).toHaveBeenCalledTimes(1); // 前提：确实发了保存
    expect((saveLlmConfig.mock.calls[0][0] as Record<string, any>).pricing).toEqual({ input: 1.5, output: 6 });
    expect(messages()).toContain('settings.llm.saved');
  });

  it('三项都留空 → 传 null（明确清掉，不是"不传"）', async () => {
    await pick('p-priced');
    await type(field('settings.llm.pricingInput'), '');
    await type(field('settings.llm.pricingCached'), '');
    await type(field('settings.llm.pricingOutput'), '');
    await click(saveButton());
    await flush();
    expect(saveLlmConfig).toHaveBeenCalledTimes(1);
    expect((saveLlmConfig.mock.calls[0][0] as Record<string, any>).pricing).toBeNull();
  });

  it('只填了输入价、没填输出价 → 不发保存请求，提示怎么说', async () => {
    await type(field('settings.llm.pricingInput'), '2');
    await click(saveButton());
    await flush();
    expect(saveLlmConfig).not.toHaveBeenCalled();
    expect(messages()).toContain('settings.llm.pricingInvalid');
  });

  it('填了负数 → 不发保存请求，提示怎么说', async () => {
    await type(field('settings.llm.pricingInput'), '2');
    await type(field('settings.llm.pricingOutput'), '-8');
    await click(saveButton());
    await flush();
    expect(saveLlmConfig).not.toHaveBeenCalled();
    expect(messages()).toContain('settings.llm.pricingInvalid');
  });
});
