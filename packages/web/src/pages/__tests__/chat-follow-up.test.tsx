// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import ChatPage from '../ChatPage';
import { api } from '../../api/client';

const { createRun, injectRunInput, optimizePrompt, previewFile } = vi.hoisted(() => ({
  createRun: vi.fn(async (_payload: { sessionId: string; goal: string; workspaceId?: string }) => ({ runId: 'new-run' })),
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
    listLlmConfigs: vi.fn(async () => ({ activeProfileId: 'first', items: [
      { profileId: 'first', name: '本地', model: 'small', isActive: true },
      { profileId: 'second', name: '备用', model: 'large', isActive: false },
    ] })),
    activateLlmConfig: vi.fn(),
    listWorkspaces: async () => ({ items: [{ id: 'ws-a', name: 'A' }, { id: 'ws-b', name: 'B' }] }),
    commands: async () => ({ items: [] }),
    workspaceFiles: async () => ({ items: [{ rel: '材料/季度 报表.csv', name: '季度 报表.csv' }] }),
    sessionArtifacts: async () => ({ filesByRun: { b: ['参考资料.md'] }, byRun: { b: [{ rel: 'report.md', name: 'report.md' }] } }),
    previewFile, optimizePrompt,
    uploadWorkspaceFile: async () => ({}),
    getSessionContextUsage: async () => ({}),
    createRun, injectRunInput,
  } };
});
vi.mock('../../i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));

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
  await act(async () => stream.onopen!());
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
  await button('report.md');
  expect(previewFile).toHaveBeenCalledWith('ws-b', 'report.md');
  await openSession('a');
  expect(mount.querySelector('textarea')?.value).toBe('只给 A');
  expect(mount.textContent).toContain('a.md');
  expect(mount.textContent).not.toContain('报告正文');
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
