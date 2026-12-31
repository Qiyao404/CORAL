// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import SettingsPage from '../SettingsPage';
import { ModelPicker } from '../../components/ModelPicker';
import { ThemeProvider } from '../../contexts/ThemeContext';

/**
 * 设置页 · 平台配置卡片里的进程身份（2026-12-25）：构建（哪一版提交、有没有未提交的改动、什么时候构建的）
 * 与进程（进程号、启动时刻）。数据来自健康接口；老版本的服务没有这些字段 → 这两行不显示。
 */

const { setFileApproval, listWorkspaces, updateWorkspace } = vi.hoisted(() => ({ setFileApproval: vi.fn(), listWorkspaces: vi.fn(), updateWorkspace: vi.fn() }));
const { health, getRunBudget, listLlmConfigs, saveLlmConfig, deleteLlmConfig, activateLlmConfig, saveRunBudget, savePersonalization } = vi.hoisted(() => ({
  health: vi.fn(), getRunBudget: vi.fn(), listLlmConfigs: vi.fn(), saveLlmConfig: vi.fn(), deleteLlmConfig: vi.fn(), activateLlmConfig: vi.fn(), saveRunBudget: vi.fn(), savePersonalization: vi.fn(),
}));

vi.mock('../../api/client', () => {
  const generic = async () => ({ items: [], proposals: [], profiles: [], settings: {}, effective: {}, usage: [] });
  const special: Record<string, unknown> = {
    health, getRunBudget, listLlmConfigs, saveLlmConfig, deleteLlmConfig, activateLlmConfig, saveRunBudget, savePersonalization,
    setFileApproval, listWorkspaces, updateWorkspace,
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
  listWorkspaces.mockResolvedValue({ items: [], autoApproveFiles: false });
  getRunBudget.mockResolvedValue({ verificationEnabled: false });
  listLlmConfigs.mockResolvedValue({ items: [] });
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

const model = { profileId: 'main', name: '主要', model: 'alpha', baseUrl: 'https://first.example/v1', isActive: true, hasApiKey: true, apiKeyMasked: '****' };
const spare = { ...model, profileId: 'spare', name: '备用', model: 'beta', isActive: false, hasApiKey: false, apiKeyMasked: '' };
const llmButton = (key: string) => [...mount.querySelectorAll('button')].find(b => b.textContent?.trim() === 'settings.llm.' + key)!;

const initial = { activeProfileId: model.profileId, items: [model, spare] };
const switched = { activeProfileId: spare.profileId, items: [{ ...model, isActive: false }, { ...spare, isActive: true }] };

async function withPicker() {
  health.mockResolvedValue({ version: '2.8.7' });
  await act(async () => root.render(<MemoryRouter><ThemeProvider><ModelPicker /><SettingsPage /></ThemeProvider></MemoryRouter>));
  await flush();
  const picker = mount.querySelector<HTMLSelectElement>('.model-picker')!;
  expect(picker.value).toBe('main');
  return async () => {
    activateLlmConfig.mockResolvedValueOnce(switched);
    await act(async () => { picker.value = 'spare'; picker.dispatchEvent(new Event('change', { bubbles: true })); });
    expect(picker.value).toBe('spare');
  };
}

it('侧栏切换模型时设置页保留已输入的内容，保存原配置不会无意切回', async () => {
  listLlmConfigs.mockResolvedValue(initial);
  const activate = await withPicker();
  const name = mount.querySelector<HTMLInputElement>('#model-name')!;
  expect(name.value).toBe('主要');
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(name, '草稿名称');
    name.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await activate();
  expect(name.value).toBe('草稿名称');
  expect(mount.querySelector('#model-savedProfiles option[value="spare"]')!.textContent).toContain('settings.llm.activeSuffix');
  expect(llmButton('activate').disabled).toBe(false);
  saveLlmConfig.mockResolvedValueOnce({ ...switched, savedProfileId: 'main' });
  await act(async () => llmButton('save').click());
  expect(saveLlmConfig).toHaveBeenCalledWith(expect.objectContaining({ profileId: 'main', name: '草稿名称', setActive: false }));
});

it('首次打开设置时慢响应不能撤销刚刚在侧栏确认的模型切换', async () => {
  let finish!: (value: typeof initial) => void;
  listLlmConfigs.mockResolvedValueOnce(initial).mockReturnValueOnce(new Promise(r => { finish = r; }));
  const activate = await withPicker();
  expect(mount.querySelector('#model-name')).toBeNull();
  await activate();
  await act(async () => finish(initial));
  expect(mount.querySelector<HTMLInputElement>('#model-name')?.value).toBe('备用');
  expect(mount.querySelector<HTMLSelectElement>('#model-savedProfiles')?.value).toBe('spare');
});

it('新建模型不代填外部地址，切换协议只改变示例，不修改用户输入', async () => {
  listLlmConfigs.mockResolvedValueOnce(initial);
  health.mockResolvedValue({ version: '2.8.7' });
  await render();
  const url = mount.querySelector<HTMLInputElement>('#model-baseUrl')!;
  expect(url.value).toBe(model.baseUrl);
  await act(async () => llmButton('new').click());
  expect(url.value).toBe('');
  expect(mount.querySelector<HTMLInputElement>('#model-model')?.value).toBe('');
  const protocol = mount.querySelector<HTMLSelectElement>('#model-provider')!;
  const example = url.placeholder;
  const own = 'https://dashscope.example/v1';
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(url, own);
    url.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => { protocol.value = 'anthropic'; protocol.dispatchEvent(new Event('change', { bubbles: true })); });
  expect(url.placeholder).not.toBe(example);
  expect(url.value).toBe(own);
  expect(mount.querySelector<HTMLInputElement>('#model-model')?.value).toBe('');
});

it('保存备用配置停在刚编辑的配置，切换后选中状态一致，取消删除不发请求', async () => {
  const data = { activeProfileId: model.profileId, items: [model, spare] };
  listLlmConfigs.mockResolvedValueOnce(data);
  health.mockResolvedValue({ version: '2.8.7' });
  await render();
  const select = mount.querySelector<HTMLSelectElement>('#model-savedProfiles')!;
  expect(select.value).toBe('main');
  await act(async () => { select.value = 'spare'; select.dispatchEvent(new Event('change', { bubbles: true })); });
  expect(select.value).toBe('spare');
  saveLlmConfig.mockResolvedValueOnce({ ...data, savedProfileId: 'spare' });
  await act(async () => llmButton('save').click());
  expect(saveLlmConfig).toHaveBeenCalledWith(expect.objectContaining({ profileId: 'spare', setActive: false }));
  expect(select.value).toBe('spare');
  expect(mount.querySelector<HTMLInputElement>('#model-name')?.value).toBe('备用');
  activateLlmConfig.mockResolvedValueOnce({ activeProfileId: 'spare', items: [{ ...model, isActive: false }, { ...spare, isActive: true }] });
  await act(async () => llmButton('activate').click());
  expect(activateLlmConfig).toHaveBeenCalledWith('spare');
  expect(llmButton('activate').disabled).toBe(true);
  const confirm = vi.fn(() => false);
  vi.stubGlobal('confirm', confirm);
  await act(async () => llmButton('delete').click());
  expect(confirm).toHaveBeenCalledOnce();
  expect(deleteLlmConfig).not.toHaveBeenCalled();
});

it('模型改到其他站点时先确认是否沿用原密钥，取消后保留正在编辑的网址', async () => {
  listLlmConfigs.mockResolvedValueOnce({ activeProfileId: 'main', items: [model] });
  health.mockResolvedValue({ version: '2.8.7' });
  await render();
  const field = mount.querySelector<HTMLInputElement>('#model-baseUrl')!;
  expect(field.value).toBe(model.baseUrl);
  const confirm = vi.fn(() => false);
  vi.stubGlobal('confirm', confirm);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, 'https://second.example/v1');
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => llmButton('save').click());
  expect(confirm).toHaveBeenCalledWith(expect.stringContaining('https://second.example'));
  expect(saveLlmConfig).not.toHaveBeenCalled();
  expect(field.value).toBe('https://second.example/v1');
});

it('常用模型表单与保存按钮直接可用，证书和费用选项独立展开', async () => {
  health.mockResolvedValue({ version: '2.8.7' });
  await render();
  const key = mount.querySelector<HTMLInputElement>('input[type=password]')!;
  expect(key).toBeTruthy();
  expect(key.closest('details')).toBeNull();
  expect(key.labels?.[0]?.textContent).toContain('settings.llm.apiKey');
  const extra = mount.querySelectorAll('section:not([hidden]) details');
  expect(extra).toHaveLength(2);
  expect(extra[0].hasAttribute('open')).toBe(false);
  expect(extra[1].querySelector('input[type=number]')).toBeTruthy();
  const save = [...mount.querySelectorAll('button')].find(b => b.textContent?.includes('settings.llm.save'))!;
  expect(save).toBeTruthy();
  expect(save.closest('details')).toBeNull();
});

it('设置里只填工作区名称或空白目录不能提交，填入路径后才可创建', async () => {
  health.mockResolvedValue({ version: '2.8.7' });
  await render();
  await act(async () => mount.querySelector<HTMLAnchorElement>('a[href*="section=workspaces"]')!.click());
  const section = mount.querySelector('section:not([hidden])')!;
  const create = [...section.querySelectorAll('button')].find(b => b.textContent?.includes('settings.ws.create'))!;
  const [name, dir] = section.querySelectorAll<HTMLInputElement>('input:not([type="checkbox"])');
  const fill = async (el: HTMLInputElement, value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await fill(name, '项目');
  expect(name.value).toBe('项目');
  expect(create.disabled).toBe(true);
  await fill(dir, '   ');
  expect(create.disabled).toBe(true);
  await fill(dir, '项目文件夹');
  expect(create.disabled).toBe(false);
});

it('新建工作区时显示全局开关下的实际写入权限，关闭后恢复询问', async () => {
  health.mockResolvedValue({ version: '2.8.7' });
  listWorkspaces.mockResolvedValueOnce({ items: [], autoApproveFiles: true });
  await render();
  await act(async () => mount.querySelector<HTMLAnchorElement>('a[href*="section=workspaces"]')!.click());
  const select = mount.querySelector<HTMLSelectElement>('section:not([hidden]) select')!;
  expect(select.value).toBe('ask');
  expect(select.selectedOptions[0].textContent).toBe('chat.autoGlobal');
  setFileApproval.mockResolvedValueOnce({ autoApproveFiles: false });
  await act(async () => mount.querySelector<HTMLInputElement>('.file-permission input')!.click());
  expect(select.value).toBe('ask');
  expect(select.selectedOptions[0].textContent).toBe('settings.ws.permAsk');
});

it('工作区原有权限可单独调整，全局设置只影响原先需要询问的工作区', async () => {
  health.mockResolvedValue({ version: '2.8.7' });
  const items = ['auto', 'ask', 'readonly'].map((permission, i) => ({ id: String(i), name: '项目' + i, dir: '项目' + i, permission }));
  listWorkspaces.mockResolvedValueOnce({ items, autoApproveFiles: true });
  await render();
  await act(async () => mount.querySelector<HTMLAnchorElement>('a[href*="section=workspaces"]')!.click());
  const selects = [...mount.querySelectorAll<HTMLSelectElement>('select[data-permission]')];
  expect(selects.map(x => x.value)).toEqual(['auto', 'ask', 'readonly']);
  expect(selects.map(x => x.selectedOptions[0].textContent)).toEqual(['chat.permAuto', 'chat.autoGlobal', 'chat.permReadonly']);
  const change = () => act(async () => {
    selects[0].value = 'readonly';
    selects[0].dispatchEvent(new Event('change', { bubbles: true }));
  });
  updateWorkspace.mockRejectedValueOnce(new Error('设置未送达'));
  await change();
  expect(updateWorkspace).toHaveBeenCalledWith('0', { permission: 'readonly' });
  expect(selects[0].value).toBe('auto');
  expect(mount.textContent).toContain('设置未送达');
  updateWorkspace.mockResolvedValueOnce({ ...items[0], permission: 'readonly' });
  await change();
  expect(selects[0].value).toBe('readonly');
  expect(setFileApproval).not.toHaveBeenCalled();
  setFileApproval.mockResolvedValueOnce({ autoApproveFiles: false });
  await act(async () => mount.querySelector<HTMLInputElement>('.file-permission input')!.click());
  expect(selects.map(x => x.selectedOptions[0].textContent)).toEqual(['chat.permReadonly', 'chat.permAsk', 'chat.permReadonly']);
});

it('工作区全局文件权限显示服务端状态，保存失败不改变开关，明确全站及只读范围', async () => {
  health.mockResolvedValue({ version: '2.8.7' });
  listWorkspaces.mockResolvedValueOnce({ items: [], autoApproveFiles: true });
  await render();
  await act(async () => mount.querySelector<HTMLAnchorElement>('a[href*="section=workspaces"]')!.click());
  expect(listWorkspaces).toHaveBeenCalled();
  const box = mount.querySelector<HTMLInputElement>('[aria-label="settings.ws.allowFiles"]')!;
  expect(box.checked).toBe(true);
  expect(box.closest('[hidden]')).toBeNull();
  expect(mount.textContent).toContain('settings.ws.allowFilesScope');
  setFileApproval.mockRejectedValueOnce(new Error('保存未送达'));
  await act(async () => box.click());
  expect(setFileApproval).toHaveBeenCalledWith(false);
  expect(box.checked).toBe(true);
  expect(mount.textContent).toContain('保存未送达');
  setFileApproval.mockResolvedValueOnce({ autoApproveFiles: false });
  await act(async () => box.click());
  expect(box.checked).toBe(false);
});

it('设置直达模型，分区可切换，交付验证显示已保存状态，写入出错不谎报', async () => {
  health.mockResolvedValue({ version: '2.8.7' });
  await render();
  expect(getRunBudget).toHaveBeenCalled();
  expect(mount.querySelector('nav [aria-current=page]')?.getAttribute('href')).toContain('section=models');
  await act(async () => mount.querySelector<HTMLAnchorElement>('a[href*="section=execution"]')!.click());
  const box = mount.querySelector<HTMLInputElement>('input[aria-label="settings.budget.verifyLabel"]')!;
  expect(box.closest('[hidden]')).toBeNull();
  expect(box.checked).toBe(false);
  saveRunBudget.mockRejectedValueOnce(new Error('not saved'));
  await act(async () => box.click());
  expect(saveRunBudget).toHaveBeenCalledWith({ verificationEnabled: true });
  expect(box.checked).toBe(false);
  expect(mount.textContent).toContain('not saved');
  saveRunBudget.mockResolvedValueOnce({ verificationEnabled: true });
  await act(async () => box.click());
  expect(box.checked).toBe(true);
});

it('读取配置失败不会用空表单冒充已加载的值，重试能恢复', async () => {
  health.mockResolvedValue({ version: '2.8.7' });
  listLlmConfigs.mockRejectedValueOnce(new Error('offline'));
  await render();
  expect(listLlmConfigs).toHaveBeenCalledOnce();
  expect(mount.querySelector('[role=alert]')?.textContent).toContain('settings.loadFailed');
  expect(mount.querySelector('input[type=password]')).toBeNull();
  await act(async () => mount.querySelector<HTMLButtonElement>('[role=alert] button')!.click());
  expect(listLlmConfigs).toHaveBeenCalledTimes(2);
  expect(mount.querySelector('input[type=password]')).toBeTruthy();
});

it('个性化开关等待服务端确认，保存失败保留旧值', async () => {
  health.mockResolvedValue({ version: '2.8.7' });
  await render();
  const btn = mount.querySelector<HTMLButtonElement>('button[role=switch]')!;
  expect(btn.getAttribute('aria-checked')).toBe('false');
  savePersonalization.mockRejectedValueOnce(new Error('cannot update'));
  await act(async () => btn.click());
  expect(savePersonalization).toHaveBeenCalledWith({ interestTags: true });
  expect(btn.getAttribute('aria-checked')).toBe('false');
  expect(mount.textContent).toContain('cannot update');
});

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
