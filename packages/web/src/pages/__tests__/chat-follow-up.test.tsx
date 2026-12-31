// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Link, MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import ChatPage from '../ChatPage';
import { api } from '../../api/client';
import { zh as skillLabels } from '../../i18n/zh.skills';

const { createRun, injectRunInput, optimizePrompt, previewFile } = vi.hoisted(() => ({
  createRun: vi.fn(async (_payload: { sessionId: string; goal: string; workspaceId?: string; requestKey?: string }) => ({ runId: 'new-run' })),
  injectRunInput: vi.fn(),
  optimizePrompt: vi.fn(),
  previewFile: vi.fn(async () => ({ name: 'report.md', kind: 'text', content: '报告正文' })),
}));

vi.mock('../../api/client', () => {
  const rows = [
    { id: 'a', session_id: 'session-a', status: 'running', workspace_id: 'ws-a' },
    { id: 'b', session_id: 'session-b', status: 'completed', workspace_id: 'ws-b' },
    { id: 'eval', session_id: 'benchmark', status: 'running' },
  ].map(row => ({ ...row, goal: row.id, automation_session: row.id === 'eval', created_at: '2026-11-01' }));
  return { api: {
    listRuns: async ({ sessionId }: { sessionId?: string }) => ({ items: rows.filter(r => !sessionId || r.session_id === sessionId) }),
    getRun: vi.fn(async (id: string) => ({
      run: { ...rows.find(row => row.id === id), final_content: id === 'b' ? '已完成任务的全文' : null },
      events: id === 'b' ? [completed(id)] : [],
    })),
    getRunEvents: vi.fn(),
    getRunCheckpoints: vi.fn(),
    listLlmConfigs: vi.fn(async () => ({ activeProfileId: 'first', items: [
      { profileId: 'first', name: '本地', model: 'small', isActive: true },
      { profileId: 'second', name: '备用', model: 'large', isActive: false },
    ] })),
    activateLlmConfig: vi.fn(),
    listWorkspaces: async () => ({ items: [{ id: 'ws-a', name: 'A' }, { id: 'ws-b', name: 'B' }] }),
    commands: async () => ({ items: [{ name: 'outline', description: '提纲' }] }),
    listSkills: async () => ({ items: [
      { name: 'web-search', description: '查找网页', tags: ['检索'] },
      { name: 'meeting-notes', source: 'builtin', description: '整理会议记录' },
    ] }),
    workspaceFiles: async () => ({ items: [{ rel: '材料/季度 报表.csv', name: '季度 报表.csv' }] }),
    sessionArtifacts: async () => ({ filesByRun: { b: ['参考资料.md'] }, byRun: { b: [{ rel: 'report.md', name: 'report.md' }] } }),
    previewFile, optimizePrompt, previewAnswer: vi.fn(), listTriggers: async () => ({ items: [] }),
    uploadWorkspaceFile: async () => ({}),
    getSessionContextUsage: async () => ({}),
    createRun, injectRunInput,
  } };
});
vi.mock('../../i18n', () => ({ useI18n: () => ({ t: (key: string, values?: Record<string, string>) =>
  values?.skill ? key + ' ' + values.skill : skillLabels[key] ?? key }) }));

function completed(runId: string) {
  return { eventId: runId + '-end', seq: 1, type: 'run.completed', runId, payload: {} };
}

class Stream {
  static open = new Set<Stream>();
  onmessage?: (event: { data: string }) => void;
  onopen?: () => void;
  constructor(readonly url: string) { Stream.open.add(this); }
  close() { Stream.open.delete(this); }
}

let mount: HTMLDivElement;
let root: Root;
beforeEach(async () => {
  vi.clearAllMocks();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('EventSource', Stream);
  localStorage.setItem('coral.workspaceId', 'ws-a');
  // 这组用例不管会话分组：关掉"长期不动自动收起"（夹具里的会话日期很旧，否则会被折进"已收起"里点不到）
  localStorage.setItem('coral.sessions.prefs', JSON.stringify({ pinned: [], collapsedAt: {}, autoCollapseDays: 0 }));
  mount = document.body.appendChild(document.createElement('div'));
  root = createRoot(mount);
  await act(async () => root.render(<MemoryRouter><ChatPage /></MemoryRouter>));
});
afterEach(async () => {
  await act(async () => root.unmount());
  mount.remove();
  localStorage.clear();
  vi.unstubAllGlobals();
});

async function openSession(id: string) {
  const item = Array.from(mount.querySelectorAll<HTMLElement>('aside p.truncate')).find(p => p.textContent === id)!;
  await act(async () => item.click());
}
async function typeMessage(text: string) {
  const area = mount.querySelector('textarea')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(area, text);
    area.dispatchEvent(new Event('input', { bubbles: true }));
  });
  return area;
}
async function submit(text: string) {
  const area = await typeMessage(text);
  await act(async () => { area.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
}

async function button(key: string) {
  const item = Array.from(mount.querySelectorAll('button')).find(b =>
    b.getAttribute('aria-label') === key || b.title === key || b.textContent.trim() === key);
  expect(item, key).toBeTruthy();
  await act(async () => item!.click());
}

it('新对话快捷入口先填草稿，执行中可直接选择完成后再发', async () => {
  await button('chat.new');
  await button('chat.exampleSummarize');
  expect(mount.querySelector('textarea')!.value).toBe('chat.notesSeed');
  expect(createRun).not.toHaveBeenCalled();
  await openSession('a');
  await typeMessage('完成后再核对一次');
  await button('chat.readyToSend');
  expect(mount.querySelector('textarea')!.value).toBe('');
  expect(mount.textContent).toContain('chat.withdraw');
  expect(injectRunInput).not.toHaveBeenCalled();
  expect(createRun).not.toHaveBeenCalled();
  await button('chat.withdraw');
  expect(mount.querySelector('textarea')!.value).toBe('完成后再核对一次');
});

it('回到窗口刷新全局权限，切换与新建工作区显示同一写入规则', async () => {
  await button('chat.new');
  const permission = mount.querySelector<HTMLSelectElement>('.workspace-permission')!;
  expect(permission.selectedOptions[0].textContent).toBe('chat.permAsk');
  const list = vi.spyOn(api, 'listWorkspaces').mockResolvedValue({
    activeId: 'ws-a', autoApproveFiles: true,
    items: [{ id: 'ws-a', name: 'A', dir: 'A', permission: 'ask' }],
  });
  try {
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(list).toHaveBeenCalledTimes(1);
    expect(permission.selectedOptions[0].textContent).toBe('chat.autoGlobal');
    const choose = mount.querySelector<HTMLSelectElement>('.workspace-choice')!;
    await act(async () => {
      choose.value = '__new__';
      choose.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const creation = mount.querySelector<HTMLSelectElement>('dialog select')!;
    expect(creation.value).toBe('ask');
    expect(creation.selectedOptions[0].textContent).toBe('chat.autoGlobal');
    await button('chat.cancel');
    expect(mount.querySelector('dialog')).toBeNull();
  } finally { list.mockRestore(); }
});

it('未绑定工作区时先保留拖入的文件，取消不写入，选好后只上传到指定位置', async () => {
  const upload = vi.spyOn(api, 'uploadWorkspaceFile');
  await button('chat.new');
  const choose = mount.querySelector<HTMLSelectElement>('.workspace-choice')!;
  await act(async () => {
    choose.value = '';
    choose.dispatchEvent(new Event('change', { bubbles: true }));
  });
  expect(choose.value).toBe('');
  const drop = async () => {
    const event = Object.assign(new Event('drop', { bubbles: true, cancelable: true }), {
      dataTransfer: { files: [new File(['测试'], '备注.txt')] },
    });
    await act(async () => { mount.querySelector('textarea')!.dispatchEvent(event); });
    expect(event.defaultPrevented).toBe(true);
    expect(upload).not.toHaveBeenCalled();
    expect(mount.querySelector('dialog')?.textContent).toContain('备注.txt');
  };
  try {
    await drop();
    await button('chat.cancel');
    expect(mount.querySelector('dialog')).toBeNull();
    expect(upload).not.toHaveBeenCalled();
    await drop();
    const target = mount.querySelector<HTMLButtonElement>('dialog [data-upload-to="ws-b"]')!;
    expect(target.textContent).toContain('B');
    await act(async () => target.click());
    expect(upload.mock.calls).toEqual([['ws-b', '备注.txt', '5rWL6K+V', 'base64']]);
    expect(choose.value).toBe('ws-b');
    await submit('核对文本');
    expect(createRun.mock.calls.at(-1)?.[0]).toMatchObject({ files: ['备注.txt'], workspaceId: 'ws-b' });
  } finally { upload.mockRestore(); }
});

it('没有可用模型时新对话直接给设置入口，配置完成后隐藏', async () => {
  await button('chat.new');
  const changed = (items: any[]) => act(async () => {
    window.dispatchEvent(new CustomEvent('coral:models-changed', { detail: { activeProfileId: 'first', items } }));
  });
  expect(mount.querySelector('details select[aria-label="app.model.switchTip"]')).toBeTruthy();
  await changed([]);
  const link = () => mount.querySelector('main .setup-model');
  expect(link()?.getAttribute('href')).toBe('/settings?section=models');
  const model = { profileId: 'first', name: '远程', model: 'default' };
  await changed([{ ...model, hasApiKey: false }]);
  expect(link()).toBeTruthy();
  await changed([{ ...model, hasApiKey: true }]);
  expect(link()).toBeNull();
});

it('拖入多份材料后同轮发送，每份都绑定到当前工作区', async () => {
  const upload = vi.spyOn(api, 'uploadWorkspaceFile');
  try {
    await openSession('b');
    const drop = Object.assign(new Event('drop', { bubbles: true, cancelable: true }), {
      dataTransfer: { files: [new File(['p'], 'P.txt'), new File(['q'], 'Q.txt')] },
    });
    await act(async () => { mount.querySelector('textarea')!.dispatchEvent(drop); });
    expect(drop.defaultPrevented).toBe(true);
    expect(upload.mock.calls.map(call => call.slice(0, 2))).toEqual([['ws-b', 'P.txt'], ['ws-b', 'Q.txt']]);
    await submit('对比材料');
    expect(createRun.mock.calls.at(-1)?.[0]).toMatchObject({ files: ['P.txt', 'Q.txt'], workspaceId: 'ws-b' });
  } finally { upload.mockRestore(); }
});

it('斜杠可用日常名称选技能，实际调用仍使用登记的标识', async () => {
  await button('chat.new');
  const area = await typeMessage('/会议纪要');
  const option = mount.querySelector('[role=option][aria-selected=true]');
  expect(option?.textContent).toContain('会议纪要');
  expect(option?.textContent).toContain('meeting-notes');
  expect(option?.textContent).toContain('决议');
  await act(async () => { area.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
  expect(area.value).toContain('meeting-notes');
  expect(createRun).not.toHaveBeenCalled();
});

it('新对话的示例不能覆盖正在写的内容，斜杠能找到登记的技能，确认只填入不发送', async () => {
  await button('chat.new');
  expect(mount.textContent).toContain('chat.exampleSummarize');
  const area = await typeMessage('/检索');
  expect(mount.textContent).not.toContain('chat.exampleSummarize');
  const match = mount.querySelector('[role=option][aria-selected=true]');
  expect(match?.textContent).toContain('web-search');
  await act(async () => { area.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
  expect(createRun).not.toHaveBeenCalled();
  expect(area.value).toContain('web-search');
  expect(mount.querySelector('[role=listbox]')).toBeNull();
  await button('chat.commands');
  expect(mount.textContent).toContain('meeting-notes');
  await act(async () => { area.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
  expect(area.value).toContain('web-search');
});

it('斜杠命令与技能都可选，保留原命令参数写法，输入法确认不触发补全', async () => {
  const area = await typeMessage('/outline');
  expect(mount.querySelector('[role=option]')?.textContent).toContain('/outline');
  const event = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true });
  Object.defineProperty(event, 'isComposing', { value: true });
  await act(async () => { area.dispatchEvent(event); });
  expect(area.value).toBe('/outline');
  await act(async () => { area.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true })); });
  expect(area.value).toBe('/outline ');
  expect(createRun).not.toHaveBeenCalled();
});

it('技能库进入新会话只预填可编辑指令，不直接执行或借用旧会话', async () => {
  await act(async () => root.render(<MemoryRouter key="skill" initialEntries={['/chat?new=1&skill=meeting-notes']}><ChatPage /></MemoryRouter>));
  const area = mount.querySelector('textarea')!;
  expect(area.value).toContain('meeting-notes');
  expect(createRun).not.toHaveBeenCalled();
  await submit(area.value + '复盘昨天的会议');
  expect(createRun).toHaveBeenCalledOnce();
  expect(createRun.mock.calls[0][0].sessionId).toMatch(/^sess_/);
  expect(createRun.mock.calls[0][0].goal).toContain('meeting-notes');
});

it('发送失败时保留原文，提示在当前对话中可关闭', async () => {
  await button('chat.new');
  vi.mocked(createRun).mockRejectedValueOnce(new Error('service offline'));
  const alert = vi.fn();
  vi.stubGlobal('alert', alert);
  await submit('网络恢复后重试');
  expect(createRun).toHaveBeenCalledOnce();
  expect(mount.querySelector('textarea')?.value).toBe('网络恢复后重试');
  expect(mount.querySelector('[role=alert]')?.textContent).toContain('service offline');
  expect(alert).not.toHaveBeenCalled();
  await button('chat.dismissError');
  expect(mount.querySelector('[role=alert]')).toBeNull();
});

it('对话内直接跳转另一轮任务与新会话时，地址和显示的会话一致，原草稿可找回', async () => {
  await act(async () => root.render(<MemoryRouter key="link" initialEntries={['/chat?session=session-a']}>
    <Link id="task" to="/chat?session=session-b&run=b">目标</Link>
    <Link id="new" to="/chat?new=1">另起</Link>
    <ChatPage />
  </MemoryRouter>));
  const area = await typeMessage('A 未发');
  expect(mount.querySelector('[data-session=session-a] [aria-current=true]')).toBeTruthy();
  await act(async () => mount.querySelector<HTMLAnchorElement>('#task')!.click());
  expect(mount.textContent).toContain('已完成任务的全文');
  expect(area.value).toBe('');
  await act(async () => mount.querySelector<HTMLAnchorElement>('#new')!.click());
  expect(mount.textContent).toContain('chat.emptyGoalTitle');
  await openSession('a');
  expect(area.value).toBe('A 未发');
  expect(createRun).not.toHaveBeenCalled();
});

it('任务中心的新建入口不继承最近会话，指定任务入口定位原对话', async () => {
  await act(async () => root.render(<MemoryRouter key="new" initialEntries={['/chat?new=1']}><ChatPage /></MemoryRouter>));
  expect(mount.textContent).toContain('chat.emptyGoalTitle');
  await submit('新请求');
  expect(createRun.mock.calls[0][0].sessionId).toMatch(/^sess_/);
  await act(async () => root.render(<MemoryRouter key="task" initialEntries={['/chat?session=session-b&run=b']}><ChatPage /></MemoryRouter>));
  expect(mount.querySelector<HTMLSelectElement>('.chat-main select')?.value).toBe('ws-b');
  expect(mount.textContent).toContain('已完成任务的全文');
  expect(vi.mocked(api.getRun).mock.calls.filter(([id]) => id === 'b')).toHaveLength(1);
  expect(Stream.open.size).toBe(0);
});

it('分支提问只显示和编辑新要求，能从继承提示回到原任务', async () => {
  const row = { id: 'b', session_id: 'session-b', parent_run_id: 'parent', fork_from_seq: 2, mode: 'free', status: 'completed',
    created_at: '2026-11-01', goal: '仅列出决定\n\n（本对话继承自 parent… 第 2 步；此前已完成：\n· 上一次提问\n）' };
  const parent = { ...row, id: 'parent', session_id: 'origin', goal: '上一次提问', parent_run_id: null, fork_from_seq: null, created_at: '2026-10-30' };
  const list = vi.spyOn(api, 'listRuns').mockImplementation(async params => ({
    items: params?.hasSession ? [row, parent] : [row], total: 1, supportsFollowUp: true,
  }));
  vi.mocked(api.getRunCheckpoints).mockResolvedValueOnce({ source: parent, items: [{ seq: 2, preview: [{ role: 'user', contentPreview: parent.goal }] }] });
  try {
    await act(async () => root.render(<MemoryRouter key="forkLine" initialEntries={['/chat?session=session-b&run=b']}><ChatPage /></MemoryRouter>));
    expect(api.getRunCheckpoints).toHaveBeenCalledWith('parent');
    expect(mount.querySelector('h1')?.textContent).toBe('仅列出决定');
    expect(mount.textContent).not.toContain('此前已完成');
    expect(mount.querySelector('[data-turn=b] a[href="/chat?session=origin&run=parent"]')).toBeTruthy();
    expect(mount.querySelector('aside button[aria-current=true]')?.closest('[inert]')).toBeNull();
    await button('chat.editPrompt');
    expect(mount.querySelector<HTMLTextAreaElement>('[aria-label="chat.editPrompt"]')?.value).toBe('仅列出决定');
  } finally { list.mockRestore(); }
});

it('侧栏的标题取完整会话的开头，翻页找回更早会话时保留选中项', async () => {
  const b = { id: 'b', session_id: 'session-b', mode: 'free', status: 'completed', created_at: '2026-11-01', goal: '中间一轮' };
  const original = api.listRuns;
  const list = vi.spyOn(api, 'listRuns').mockImplementation(async params => {
    if (!params?.hasSession) return original(params);
    if (params.offset) return { total: 2, items: [{ ...b, id: 'early', session_id: 'early', goal: '早期对话' }] };
    return { total: 2, items: [b], sessions: { 'session-b': { title: '对话最初的标题', count: 203 } } };
  });
  try {
    await act(async () => root.render(<MemoryRouter key="old-list" initialEntries={['/chat?session=session-b']}><ChatPage /></MemoryRouter>));
    expect(mount.querySelector('h1')?.textContent).toBe('对话最初的标题');
    expect(mount.querySelector('aside [aria-current=true]')?.textContent).toContain('对话最初的标题');
    expect(mount.textContent).not.toContain('早期对话');
    await button('chat.moreSessions');
    expect(mount.textContent).toContain('早期对话');
    expect(mount.textContent).not.toContain('chat.moreSessions');
    expect(mount.querySelector('[data-turn=b]')?.textContent).toContain('已完成任务的全文');
    const search = mount.querySelector('aside input[type="search"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(search, '最初的标题');
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(mount.querySelector('aside [aria-current=true]')?.textContent).toContain('对话最初的标题');
    expect(mount.textContent).not.toContain('早期对话');
  } finally { list.mockRestore(); }
});

it('原对话追加新消息后仍排在分支前面，组标题保留最初的问题', async () => {
  const original = api.listRuns;
  const task = { mode: 'free', status: 'completed', session_id: 'session-b' };
  const list = vi.spyOn(api, 'listRuns').mockImplementation(async params => !params?.hasSession ? original(params) : ({
    items: [
      { ...task, id: 'b', goal: '继续', created_at: '2026-11-03' },
      { ...task, id: 'branch', session_id: 'copy', parent_run_id: 'first', goal: '核对日期', created_at: '2026-11-02' },
      { ...task, id: 'first', goal: '分组整理会议纪要', created_at: '2026-11-01' },
    ],
  }));
  try {
    await act(async () => root.render(<MemoryRouter key="branches" initialEntries={['/chat?session=session-b']}><ChatPage /></MemoryRouter>));
    const group = mount.querySelector('aside button[aria-expanded=true] .lucide-git-branch')?.closest('button');
    expect(group?.textContent).toContain('chat.threadsRuns');
    expect([...mount.querySelectorAll('[data-session]')].map(r => r.getAttribute('data-session'))).toEqual(['session-b', 'copy']);
    expect(group?.getAttribute('title')).toBe('分组整理会议纪要');
    expect(group?.textContent).toContain('分组整理会议纪要');
    const origin = mount.querySelector('[data-session="session-b"] button')!;
    expect(origin.getAttribute('title')).toBe('分组整理会议纪要');
    expect(origin.querySelector('p')?.textContent).toBe('chat.originalThread');
    expect(mount.querySelector('[data-session="copy"] button p')?.textContent).toBe('核对日期');
  } finally { list.mockRestore(); }
});

it('读过第二页再回到对话时保留早期会话，并用刚拉取的状态更新第一页', async () => {
  const original = api.listRuns;
  const first = { id: 'a', session_id: 'session-a', mode: 'free', status: 'running', created_at: '2026-11-01', goal: '正在整理' };
  const sameSession = Array.from({ length: 199 }, (_, i) => ({ ...first, id: 'past-' + i, session_id: 'past' }));
  let status = 'running';
  const list = vi.spyOn(api, 'listRuns').mockImplementation(async params => {
    if (!params?.hasSession) return original(params);
    return { total: 201, items: params.offset ? [{ ...first, id: 'old', session_id: 'early', goal: '早期对话' }]
      : [{ ...first, status }, ...sameSession] };
  });
  const render = (visible: boolean) => act(async () => root.render(
    <MemoryRouter key="paged" initialEntries={['/chat?new=1']}><ChatPage visible={visible} /></MemoryRouter>));
  const summary = () => mount.querySelector('[data-session="session-a"]')?.textContent;
  try {
    await render(true);
    await button('chat.moreSessions');
    expect(summary()).toContain('chat.statusRunning');
    expect(mount.textContent).toContain('早期对话');
    await render(false);
    status = 'completed';
    await render(true);
    expect(mount.textContent).toContain('早期对话');
    expect(summary()).toContain('chat.statusCompleted');
  } finally { list.mockRestore(); }
});

it('长会话按页向前读，补齐搜索命中的旧轮时去重，并且不切走最新轮', async () => {
  const older = { id: 'first', session_id: 'session-b', mode: 'free', status: 'completed', created_at: '2026-09-01', goal: '头一轮', final_content: '旧回答' };
  const all = [{ ...older, id: 'b', created_at: '2026-11-01' }, ...Array.from({ length: 50 }, (_, i) =>
    ({ ...older, id: 'history-' + i, created_at: new Date(Date.UTC(2026, 9, 30 - i)).toISOString() })), older];
  const original = api.listRuns;
  const list = vi.spyOn(api, 'listRuns').mockImplementation(async params => {
    if (params?.sessionId !== 'session-b') return original(params);
    const { offset = 0, limit = 50 } = params;
    return { items: all.slice(offset, offset + limit), total: all.length };
  });
  vi.mocked(api.getRun).mockResolvedValueOnce({ run: older, events: [] });
  try {
    await act(async () => root.render(<MemoryRouter key="paging" initialEntries={['/chat?session=session-b&run=first']}><ChatPage /></MemoryRouter>));
    const ids = () => Array.from(mount.querySelectorAll<HTMLElement>('[data-turn]'), el => el.dataset.turn);
    expect(ids().length).toBeLessThan(all.length);
    expect(ids()[0]).toBe('first');
    expect(ids().at(-1)).toBe('b');
    list.mockRejectedValueOnce(new Error('offline'));
    const visible = ids();
    await button('chat.loadEarlier');
    expect(mount.textContent).toContain('chat.earlierFailed');
    expect(ids()).toEqual(visible);
    await button('chat.loadEarlier');
    expect(ids().length).toBeGreaterThan(visible.length);
    await button('chat.loadEarlier');
    expect(ids()).toEqual(all.map(r => r.id).reverse());
    expect(mount.textContent).not.toContain('chat.loadEarlier');
    expect(mount.textContent).not.toContain('chat.earlierFailed');
    expect(mount.querySelector('[data-turn=b]')?.textContent).toContain('已完成任务的全文');
  } finally { list.mockRestore(); }
});

it('单个任务读取失败时能原地重试，不能当成仍在执行的任务', async () => {
  vi.mocked(api.getRun).mockRejectedValueOnce(new Error('offline'));
  await act(async () => root.render(<MemoryRouter key="broken" initialEntries={['/chat?run=unreachable']}><ChatPage /></MemoryRouter>));
  expect(mount.textContent).toContain('chat.runUnavailable');
  expect(mount.textContent).not.toContain('chat.waitingEvents');
  expect(mount.querySelector('[aria-label="chat.pause"]')).toBeNull();
  vi.mocked(api.getRun).mockResolvedValueOnce({ run: { id: 'unreachable', status: 'completed', final_content: '恢复后的正文' }, events: [] });
  await button('tasks.retry');
  expect(mount.textContent).toContain('恢复后的正文');
  expect(mount.textContent).not.toContain('chat.runUnavailable');
  expect(Stream.open.size).toBe(0);
});

it('查找早于当前列表的轮次时按编号补取，保留最新轮，绝不拼入其他会话', async () => {
  const older = { id: 'older', session_id: 'session-b', mode: 'free', goal: '很早的一次提问', status: 'completed', final_content: '旧回答', created_at: '2026-09-01' };
  vi.mocked(api.getRun).mockResolvedValueOnce({ run: older, events: [] });
  await act(async () => root.render(<MemoryRouter key="old" initialEntries={['/chat?session=session-b&run=older']}>
    <Link id="other" to="/chat?session=session-b&run=foreign">切换</Link><ChatPage />
  </MemoryRouter>));
  expect(api.getRun).toHaveBeenCalledWith('older');
  expect(mount.querySelector('[data-turn=older]')?.textContent).toContain('旧回答');
  expect(mount.querySelector('[data-turn=older]')?.textContent).toContain('chat.taskTarget');
  expect(mount.querySelector('[data-turn=b]')?.textContent).toContain('已完成任务的全文');
  vi.mocked(api.getRun).mockResolvedValueOnce({ run: { ...older, id: 'foreign', session_id: 'other', final_content: '另一组的内容' }, events: [] });
  await act(async () => mount.querySelector<HTMLAnchorElement>('#other')!.click());
  expect(api.getRun).toHaveBeenCalledWith('foreign');
  expect(mount.textContent).not.toContain('另一组的内容');
  expect(mount.querySelector('[data-turn=older]')).toBeNull();
  expect(mount.textContent).toContain('chat.targetUnavailable');
});

it('归档任务没有保留事件时按任务状态展示全文，不再停在正在执行', async () => {
  vi.mocked(api.getRun).mockResolvedValueOnce({ run: { id: 'archive', goal: '旧资料', status: 'completed', final_content: '归档正文' }, events: [] });
  await act(async () => root.render(<MemoryRouter key="archive" initialEntries={['/chat?run=archive']}><ChatPage /></MemoryRouter>));
  expect(api.getRun).toHaveBeenCalledWith('archive');
  expect(mount.querySelector('[data-turn=archive]')?.textContent).toContain('归档正文');
  expect(mount.textContent).not.toContain('chat.inProgress');
  expect(mount.textContent).not.toContain('chat.waitingEvents');
  expect(Stream.open.size).toBe(0);
});

it('无会话的待答任务只订阅链接指定的运行，不能跳到最近会话', async () => {
  await act(async () => root.render(<MemoryRouter key="independent" initialEntries={['/chat?run=standalone']}>
    <Link id="other" to="/chat?run=next">另一条</Link>
    <ChatPage />
  </MemoryRouter>));
  expect([...Stream.open].map(e => e.url)).toEqual(['/api/runs/standalone/stream']);
  expect(mount.querySelector('aside [aria-current=true]')).toBeNull();
  await act(async () => mount.querySelector<HTMLAnchorElement>('#other')!.click());
  expect([...Stream.open].map(e => e.url)).toEqual(['/api/runs/next/stream']);
});

it('重新进入运行中任务只接收游标后的新事件，断线重连时补齐乱序内容并去重', async () => {
  await openSession('b');
  const delta = (seq: number, text: string) => ({
    runId: 'a', eventId: String(seq), seq, type: 'loop.delta', payload: { step: 1, delta: text },
  });
  vi.mocked(api.getRun).mockResolvedValueOnce({ run: { id: 'a', status: 'running' }, events: [delta(1, '甲')] });
  const saved = HTMLElement.prototype.animate;
  const animate = vi.fn();
  HTMLElement.prototype.animate = animate;
  try {
    await openSession('a');
    expect(mount.textContent).toContain('甲');
    expect(animate.mock.calls.filter(([frames]) => frames[0]?.filter === 'blur(6px)')).toHaveLength(0);
  } finally { HTMLElement.prototype.animate = saved; }
  const stream = [...Stream.open][0];
  expect(stream.url).toBe('/api/runs/a/stream?afterSeq=1');
  await act(async () => {
    stream.onopen!();
    // 技能的进度广播不落入运行事件表，不得把补拉起点向前推。
    stream.onmessage!({ data: JSON.stringify({ eventId: 'transient', type: 'skill.progress', payload: { percent: 25 } }) });
  });
  expect(api.getRunEvents).not.toHaveBeenCalled();
  vi.mocked(api.getRunEvents).mockResolvedValueOnce({ items: [delta(2, '乙'), delta(3, '丙')], nextAfterSeq: 3 })
    .mockResolvedValueOnce({ items: [], nextAfterSeq: 3 });
  await act(async () => {
    stream.onopen!();
    stream.onmessage!({ data: JSON.stringify(delta(3, '丙')) });
  });
  expect(api.getRunEvents).toHaveBeenNthCalledWith(1, 'a', 1);
  expect(api.getRunEvents).toHaveBeenNthCalledWith(2, 'a', 3);
  expect(mount.querySelector('.chat-bubble-ai')?.textContent).toBe('甲乙丙');
});

it('终稿直接生成的网页按任务编号下载，预览只展示源码，跨工作区不会误取同名文件', async () => {
  const art = { name: '茶会.html', rel: '茶会.html', action: 'download' };
  const source = '<html><body><script>window.alert(1)</script></body></html>';
  const spy = vi.spyOn(api, 'sessionArtifacts').mockResolvedValue({ byRun: { b: [art] } });
  vi.mocked(api.previewAnswer).mockResolvedValueOnce({ name: art.name, kind: 'text', content: source, rawUrl: '/api/runs/b/download' });
  try {
    await openSession('b');
    expect(spy).toHaveBeenCalledWith('session-b');
    expect(mount.querySelector('a[download="茶会.html"]')?.getAttribute('href')).toBe('/api/runs/b/download');
    await button('茶会.html');
    expect(api.previewAnswer).toHaveBeenCalledWith('b');
    expect(previewFile).not.toHaveBeenCalled();
    expect(mount.querySelector('.preview-pane')?.textContent).toContain(source);
    expect(mount.querySelector('.preview-pane script')).toBeNull();
    expect(mount.querySelector('.preview-pane a[download]')?.getAttribute('href')).toBe('/api/runs/b/download');
  } finally { spy.mockRestore(); }
});

it('来回切换会话隔离草稿、附件和工作区，预览跟随产物来源', async () => {
  await openSession('a');
  await typeMessage('只给 A');
  const upload = mount.querySelector<HTMLInputElement>('input[type=file]')!;
  await act(async () => {
    Object.defineProperty(upload, 'files', { value: [new File(['abc'], 'a.md')] });
    upload.dispatchEvent(new Event('change', { bubbles: true }));
  });
  expect(mount.textContent).toContain('a.md');
  await openSession('b');
  expect(mount.querySelector('textarea')?.value).toBe('');
  expect(mount.textContent).not.toContain('a.md');
  expect(mount.querySelector<HTMLSelectElement>('.chat-main select')?.value).toBe('ws-b');
  const ws = mount.querySelector<HTMLSelectElement>('.chat-main select')!;
  await act(async () => { ws.value = 'ws-a'; ws.dispatchEvent(new Event('change', { bubbles: true })); });
  expect(mount.querySelector('a[download="report.md"]')?.getAttribute('href')).toBe('/api/workspaces/ws-b/raw?path=report.md&download=1');
  await button('report.md');
  expect(previewFile).toHaveBeenCalledWith('ws-b', 'report.md');
  await openSession('a');
  expect(mount.querySelector('textarea')?.value).toBe('只给 A');
  expect(mount.textContent).toContain('a.md');
  expect(mount.textContent).not.toContain('报告正文');
});

it('电子邮箱不触发文件补全，点选或键盘选择工作区文件后关闭菜单', async () => {
  await openSession('b');
  const area = await typeMessage('请发给 person@');
  expect(area.value).toBe('请发给 person@');
  expect(mount.textContent).not.toContain('chat.atFileHint');
  await typeMessage('对照 @季度');
  const option = mount.querySelector<HTMLElement>('#file-choices [role=option]')!;
  expect(option.textContent).toContain('季度 报表.csv');
  expect(area.getAttribute('aria-activedescendant')).toBe(option.id);
  await act(async () => { area.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, isComposing: true })); });
  expect(createRun).not.toHaveBeenCalled();
  expect(area.value).toBe('对照 @季度');
  await act(async () => option.click());
  expect(area.value).toBe('对照 @"材料/季度 报表.csv" ');
  expect(mount.querySelector('#file-choices')).toBeNull();
});

it('已发送的附件刷新后可从原工作区预览，引用含空格的文件不把内部指令放进标题', async () => {
  await openSession('b');
  expect(mount.querySelector<HTMLSelectElement>('.chat-main select')?.value).toBe('ws-b');
  await button('参考资料.md');
  expect(previewFile).toHaveBeenCalledWith('ws-b', '参考资料.md');
  await act(async () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })));
  const area = await typeMessage('请核对 @季度');
  await act(async () => { area.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true })); });
  expect(area.value).toBe('请核对 @"材料/季度 报表.csv" ');
  await button('chat.send');
  expect(createRun).toHaveBeenCalledWith(expect.objectContaining({
    goal: '请核对 @"材料/季度 报表.csv"', workspaceId: 'ws-b', files: ['材料/季度 报表.csv'],
  }));
});

it('网络丢失回执时原样重试复用编号，主动另发即使内容相同也另起编号', async () => {
  await button('chat.new');
  createRun.mockRejectedValueOnce(new TypeError('network'));
  await submit('列出要点');
  const first = createRun.mock.calls[0][0];
  expect(first.goal).toBe('列出要点');
  expect(first.requestKey).toMatch(/^[a-zA-Z0-9_-]{16,64}$/);
  await button('chat.send');
  expect(createRun.mock.calls[1][0]).toEqual(first);
  await button('chat.new');
  await submit('列出要点');
  expect(createRun.mock.calls[2][0].requestKey).not.toBe(first.requestKey);
});

it('回执丢失可用提示内的重试按钮，不重复执行也不主动改写内容', async () => {
  await button('chat.new');
  createRun.mockRejectedValueOnce(new TypeError('Failed to fetch'));
  await submit('检查输入');
  expect(createRun).toHaveBeenCalledOnce();
  const first = createRun.mock.calls[0][0];
  expect(first.requestKey).toBeTruthy();
  expect(mount.querySelector('[role=alert]')?.textContent).not.toContain('Failed to fetch');
  await button('tasks.retry');
  expect(createRun).toHaveBeenCalledTimes(2);
  expect(createRun.mock.calls[1][0]).toEqual(first);
  expect(mount.querySelector('[role=alert]')).toBeNull();
});

it('网络失败后改了内容再发，不能复用原请求编号', async () => {
  await openSession('b');
  createRun.mockRejectedValueOnce(new TypeError('network'));
  await submit('列出要点');
  expect(createRun.mock.calls[0][0].goal).toBe('列出要点');
  await submit('只列三点');
  const [a, b] = createRun.mock.calls.map(([body]) => body);
  expect(b.sessionId).toBe(a.sessionId);
  expect(b.requestKey).not.toBe(a.requestKey);
});

it('输入区显示全局模型，切换中禁用重复选择，并使用服务端确认的配置', async () => {
  // 输入区现在有两个下拉（回答模式在左、模型在右）：按无障碍标签找模型那一个，不再依赖"第一个 select"
  const picker = mount.querySelector<HTMLSelectElement>('.composer-tools select[aria-label="app.model.switchTip"]');
  expect(picker?.value).toBe('first');
  let finish!: (result: any) => void;
  vi.mocked(api.activateLlmConfig).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  await act(async () => {
    picker!.value = 'second';
    picker!.dispatchEvent(new Event('change', { bubbles: true }));
  });
  expect(api.activateLlmConfig).toHaveBeenCalledWith('second');
  expect(picker!.disabled).toBe(true);
  await act(async () => finish({ activeProfileId: 'second', items: [
    { profileId: 'second', name: '备用', model: 'large', isActive: true },
  ] }));
  expect(picker!.value).toBe('second');
  expect(picker!.disabled).toBe(false);
});

it('新对话的未发草稿可在历史里找回，清空后不留空白记录', async () => {
  await button('chat.new');
  await typeMessage('随时可以找回');
  await openSession('a');
  const draft = () => Array.from(mount.querySelectorAll<HTMLButtonElement>('aside button')).find(b => b.textContent.includes('随时可以找回'));
  expect(draft()).toBeTruthy();
  await act(async () => draft()!.click());
  expect(mount.querySelector('textarea')?.value).toBe('随时可以找回');
  await typeMessage('');
  await openSession('a');
  expect(draft()).toBeUndefined();
});

it('运行中仍能点击发送，排队后允许撤回，撤回不覆盖新草稿', async () => {
  await openSession('a');
  const area = await typeMessage('排队文本');
  await button('chat.send');
  await button('chat.injectQueue');
  expect(area.value).toBe('');
  await typeMessage('新草稿');
  await button('chat.withdraw');
  expect(area.value).toContain('排队文本');
  expect(area.value).toContain('新草稿');
  expect(mount.textContent).not.toContain('chat.queuedWaiting');
  expect(createRun).not.toHaveBeenCalled();
});

it('补充请求网络失败不能悄悄创建另一轮，文本可重试', async () => {
  injectRunInput.mockRejectedValueOnce(new Error('offline'));
  await openSession('a');
  await submit('仅补充当前任务');
  await button('chat.injectNow');
  expect(injectRunInput).toHaveBeenCalledOnce();
  expect(createRun).not.toHaveBeenCalled();
  expect(mount.querySelector('textarea')?.value).toBe('仅补充当前任务');
  expect(mount.textContent).toContain('chat.injectFailed');
});

it('迟到的提示词优化结果不覆盖另一会话', async () => {
  let finish!: (result: { optimized: string }) => void;
  optimizePrompt.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  await openSession('a');
  await typeMessage('请求优化');
  await button('chat.optimizeButtonTitle');
  expect(optimizePrompt).toHaveBeenCalledOnce();
  await openSession('b');
  await act(async () => finish({ optimized: 'A 专用优化结果' }));
  expect(mount.textContent).not.toContain('chat.applyOptimized');
});

it('在 B 中浏览时，A 的排队消息只在 A 结束后发往原会话和工作区', async () => {
  await openSession('a');
  await submit('A follow-up');
  const queue = Array.from(mount.querySelectorAll('button')).find(b => b.textContent.includes('chat.injectQueue'))!;
  await act(async () => queue.click());
  await openSession('b');
  expect(createRun).not.toHaveBeenCalled();

  const workspace = mount.querySelector<HTMLSelectElement>('.chat-main select')!;
  await act(async () => {
    workspace.value = 'ws-b';
    workspace.dispatchEvent(new Event('change', { bubbles: true }));
  });
  const draft = await typeMessage('B draft');
  await act(async () => {
    for (const stream of Stream.open) {
      if (stream.url === '/api/runs/a/stream') stream.onmessage?.({ data: JSON.stringify(completed('a')) });
    }
  });
  expect(createRun).toHaveBeenCalledTimes(1);
  expect(createRun).toHaveBeenCalledWith(expect.objectContaining({ goal: 'A follow-up', sessionId: 'session-a', workspaceId: 'ws-a' }));
  expect(draft.value).toBe('B draft');
});

it('旧服务不显示会被当作普通对话提交的修改入口', async () => {
  await openSession('a');
  expect(mount.textContent).toContain('chat.reportNow');
  expect(mount.textContent).not.toContain('chat.editPrompt');
});

it('运行中的评测会话直接新开个人会话', async () => {
  await openSession('eval');
  await submit('personal request');
  expect(createRun).toHaveBeenCalledTimes(1);
  expect(createRun.mock.calls[0][0].sessionId).toMatch(/^sess_/);
  expect(injectRunInput).not.toHaveBeenCalled();
  expect([...Stream.open].map(stream => stream.url)).toContain('/api/runs/new-run/stream');
});
