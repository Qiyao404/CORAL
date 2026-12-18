// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import SettingsPage from '../SettingsPage';
import { ThemeProvider } from '../../contexts/ThemeContext';

/**
 * 设置页 · 模型配置里的"自建 / 私有部署端点"三项（2026-12-17）：
 *  · 思考档位、思考预算 —— 写进配置的"额外请求体字段"（只管这两个键，别的键原样保留）
 *  · CA 证书 —— 自签证书的端点填这里
 * 表单回显要忠实，保存时传出去的要是用户看到的东西；服务端报的错要原样显示。
 * 这里不出现任何真实部署的地址、模型名或证书。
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

const CERT = ['-----BEGIN CERTIFICATE-----', 'MIIBrzCCATmgAwIBAgIU', '-----END CERTIFICATE-----'].join('\n');
const CLOUD = {
  profileId: 'p-cloud', name: '云端', provider: 'openai-compat', baseUrl: 'https://cloud.test/v1', model: 'cloud-model',
  isActive: true, apiKeyMasked: '********0002', hasApiKey: true,
};
const SELF_HOSTED = {
  profileId: 'p-self', name: '自建端点', provider: 'openai-compat', baseUrl: 'https://unit.test/v1', model: 'unit-model',
  isActive: false, apiKeyMasked: '********0001', hasApiKey: true,
  caCert: CERT, extraBody: { reasoning_effort: 'low', reasoning_budget_tokens: 512, top_k: 20 },
};
const THINK_ONLY = {
  profileId: 'p-think', name: '只带思考档位', provider: 'openai-compat', baseUrl: 'https://think.test/v1', model: 'think-model',
  isActive: false, apiKeyMasked: '********0003', hasApiKey: true,
  extraBody: { reasoning_effort: 'low', reasoning_budget_tokens: 512 },
};

let mount: HTMLDivElement;
let root: Root;

const card = () => {
  const heading = [...mount.querySelectorAll('h2')].find(h => h.textContent?.includes('settings.llm.title'));
  if (!heading?.parentElement) throw new Error('没找到"模型配置"卡片');
  return heading.parentElement;
};
/** 按"字段名"找输入控件：字段名在 <label> 里，控件是它的同级元素 */
const field = (labelKey: string) => {
  const label = [...card().querySelectorAll('label')].find(l => l.textContent?.trim() === labelKey);
  if (!label?.parentElement) throw new Error(`没找到字段：${labelKey}`);
  const control = label.parentElement.querySelector('input, select, textarea');
  if (!control) throw new Error(`字段 ${labelKey} 下面没有输入控件`);
  return control as HTMLInputElement;
};
const select = (key: string) => field(key) as unknown as HTMLSelectElement;
const saveButton = () => [...card().querySelectorAll('button')].find(b => b.textContent?.trim() === 'settings.llm.save')!;
/** 卡片里的状态提示那一行（"已保存" / 报错原因都显示在这里；按整段比，避免和字段名"已保存配置"前缀撞车） */
const messages = () => [...card().querySelectorAll('p.mt-3')].map(p => p.textContent?.trim() ?? '');
const flush = async () => { await act(async () => { await new Promise(r => setTimeout(r, 0)); }); };
const click = async (el: Element) => { await act(async () => { el.dispatchEvent(new MouseEvent('click', { bubbles: true })); }); };
const setNative = async (el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string, proto: any, event: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto.prototype, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event(event, { bubbles: true }));
  });
};
const type = (el: HTMLInputElement | HTMLTextAreaElement, value: string) =>
  setNative(el, value, el instanceof HTMLTextAreaElement ? HTMLTextAreaElement : HTMLInputElement, 'input');
const pick = async (profileId: string) => {
  await setNative(select('settings.llm.savedProfiles'), profileId, HTMLSelectElement, 'change');
  await flush();
};

beforeEach(async () => {
  vi.clearAllMocks();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  listLlmConfigs.mockResolvedValue({ items: [CLOUD, SELF_HOSTED, THINK_ONLY], activeProfileId: 'p-cloud' });
  saveLlmConfig.mockImplementation(async (payload: Record<string, unknown>) => ({
    items: [{ ...CLOUD, ...(payload.profileId === 'p-cloud' ? payload : {}) }, SELF_HOSTED, THINK_ONLY], activeProfileId: 'p-cloud',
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

describe('设置页 · 模型配置：自建 / 私有部署端点', () => {
  it('默认选中的是当前生效的配置（云端，没有这些字段）→ 三项都是空 / 不发送', () => {
    expect(field('settings.llm.name')).toHaveProperty('value', '云端'); // 前提：表单里是这条配置
    expect(select('settings.llm.reasoningEffort').value).toBe('');
    expect(field('settings.llm.reasoningBudget')).toHaveProperty('value', '');
    expect(field('settings.llm.caCert')).toHaveProperty('value', '');
  });

  it('切到带证书与思考档位的配置 → 如实回显：证书原文、档位、预算', async () => {
    await pick('p-self');
    expect(field('settings.llm.name')).toHaveProperty('value', '自建端点'); // 前提
    expect(field('settings.llm.caCert')).toHaveProperty('value', CERT);
    expect(select('settings.llm.reasoningEffort').value).toBe('low');
    expect(field('settings.llm.reasoningBudget')).toHaveProperty('value', '512');
  });

  it('改档位与预算后保存 → 这两项进"额外请求体字段"，证书原样，配置里别的额外字段（如 top_k）不丢', async () => {
    await pick('p-self');
    await setNative(select('settings.llm.reasoningEffort'), 'medium', HTMLSelectElement, 'change');
    await type(field('settings.llm.reasoningBudget'), '1024');
    await click(saveButton());
    await flush();
    expect(saveLlmConfig).toHaveBeenCalledTimes(1); // 前提：确实发了保存
    const payload = saveLlmConfig.mock.calls[0][0] as Record<string, any>;
    expect(payload.profileId).toBe('p-self');
    expect(payload.name).toBe('自建端点');
    expect(payload.caCert).toBe(CERT);
    expect(payload.extraBody).toEqual({ top_k: 20, reasoning_effort: 'medium', reasoning_budget_tokens: 1024 });
    expect(messages()).toEqual(['settings.llm.saved']);
  });

  it('档位选"关闭思考" → 不带思考预算（哪怕预算框里原来有数字），预算框不可编辑', async () => {
    await pick('p-self');
    expect(field('settings.llm.reasoningBudget')).toHaveProperty('value', '512'); // 前提：原来有预算
    await setNative(select('settings.llm.reasoningEffort'), 'none', HTMLSelectElement, 'change');
    expect(field('settings.llm.reasoningBudget')).toHaveProperty('disabled', true);
    await click(saveButton());
    await flush();
    const payload = saveLlmConfig.mock.calls[0][0] as Record<string, any>;
    expect(payload.extraBody).toEqual({ top_k: 20, reasoning_effort: 'none' });
  });

  it('档位改回"不发送"、且没有别的额外字段 → 额外字段传 null（明确清掉，不是不传）', async () => {
    await pick('p-think');
    expect(select('settings.llm.reasoningEffort').value).toBe('low'); // 前提
    await setNative(select('settings.llm.reasoningEffort'), '', HTMLSelectElement, 'change');
    await click(saveButton());
    await flush();
    const payload = saveLlmConfig.mock.calls[0][0] as Record<string, any>;
    expect(payload.extraBody).toBeNull();
    expect(payload.caCert).toBeNull();
  });

  it('预算填了小数 / 负数 → 不发保存请求，提示要填非负整数（非数字在数字输入框里本来就输不进去）', async () => {
    await pick('p-self');
    for (const bad of ['1.5', '-3', '1024.25']) {
      await type(field('settings.llm.reasoningBudget'), bad);
      expect(field('settings.llm.reasoningBudget')).toHaveProperty('value', bad); // 前提：这个值确实进了输入框
      await click(saveButton());
      await flush();
    }
    expect(saveLlmConfig).not.toHaveBeenCalled();
    expect(messages()).toEqual(['settings.llm.budgetInvalid']);
  });

  it('预算填 0 → 合法（0 = 不单独限制），照常保存', async () => {
    await pick('p-self');
    await type(field('settings.llm.reasoningBudget'), '0');
    await click(saveButton());
    await flush();
    const payload = saveLlmConfig.mock.calls[0][0] as Record<string, any>;
    expect(payload.extraBody).toEqual({ top_k: 20, reasoning_effort: 'low', reasoning_budget_tokens: 0 });
  });

  it('清空证书后保存 → 证书传 null（明确清掉）', async () => {
    await pick('p-self');
    await type(field('settings.llm.caCert'), '   ');
    await click(saveButton());
    await flush();
    const payload = saveLlmConfig.mock.calls[0][0] as Record<string, any>;
    expect(payload.caCert).toBeNull();
  });

  it('配置里的档位不在常用选项里（如 high）→ 下拉里原样列出这个值，不会被悄悄改成别的', async () => {
    listLlmConfigs.mockResolvedValue({
      items: [CLOUD, { ...THINK_ONLY, extraBody: { reasoning_effort: 'high' } }], activeProfileId: 'p-cloud',
    });
    await act(async () => root.unmount());
    root = createRoot(mount);
    await act(async () => root.render(<MemoryRouter><ThemeProvider><SettingsPage /></ThemeProvider></MemoryRouter>));
    await flush();
    await pick('p-think');
    const effort = select('settings.llm.reasoningEffort');
    expect(effort.value).toBe('high');
    expect([...effort.options].map(o => o.value)).toContain('high');
  });

  it('点"新建配置" → 三项清空', async () => {
    await pick('p-self');
    expect(field('settings.llm.caCert')).toHaveProperty('value', CERT); // 前提
    await click([...card().querySelectorAll('button')].find(b => b.textContent?.trim() === 'settings.llm.new')!);
    await flush();
    expect(select('settings.llm.reasoningEffort').value).toBe('');
    expect(field('settings.llm.reasoningBudget')).toHaveProperty('value', '');
    expect(field('settings.llm.caCert')).toHaveProperty('value', '');
  });

  it('保存被服务端拒绝（如证书不合法）→ 原因原样显示，不显示"已保存"', async () => {
    await pick('p-self');
    saveLlmConfig.mockRejectedValue(new Error('CA 证书无法解析：不是合法的 PEM 证书'));
    await click(saveButton());
    await flush();
    expect(messages()).toEqual(['CA 证书无法解析：不是合法的 PEM 证书']);
  });
});
