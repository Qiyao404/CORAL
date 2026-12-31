// @vitest-environment happy-dom
import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import HooksPage from '../HooksPage';
import SkillBuilderPage from '../SkillBuilderPage';
import WorkflowPage from '../WorkflowPage';
import { zh as workflow } from '../../i18n/zh.workflow';
import TimeTravelPage from '../TimeTravelPage';
import { api } from '../../api/client';

const calls = vi.hoisted(() => ({
  getHooks: vi.fn(), saveHooks: vi.fn(), getBuilderSession: vi.fn(),
  createBuilderSession: vi.fn(async () => ({ sessionId: 'builder' })),
  resolveApproval: vi.fn(), sendBuilderMessage: vi.fn(), validateGraph: vi.fn(), createGraphRun: vi.fn(), getRunCheckpoints: vi.fn(), forkRun: vi.fn(),
}));
vi.mock('../../api/client', () => ({ api: {
  ...calls,
  listWorkspaces: async () => ({ items: [] }), listResumable: async () => ({ items: [] }),
  listRuns: vi.fn(async () => ({ items: ['甲', '乙'].map((goal, i) => ({
    id: 'task' + i, goal: '检查' + goal, mode: 'free', session_id: 'review', status: 'completed', created_at: '2026-12-2' + i,
  })) })),
} }));
vi.mock('../../i18n', () => ({ useI18n: () => ({ t: (key: string) => key === 'workflow.defaultYaml' ? workflow[key] : key }) }));
vi.mock('../../hooks/useRunStream', () => ({ useRunStream: (id?: string) => ({
  events: id ? (id === 'parallel' ? [
    { type: 'node.approval_required', payload: { approvalId: 'a', node: 'one', input: { path: 'first.csv' } } },
    { type: 'node.approval_required', payload: { approvalId: 'b', node: 'two', input: { path: 'second.csv' } } },
    { type: 'node.approval_resolved', payload: { approvalId: 'b', node: 'two', approved: true } },
  ] : [
    { type: 'artifact', payload: { node: 'one', name: '第一份.md', rel: '交付/第一份.md' } },
    { type: 'graph.node_completed', payload: { node: 'one', outputs: { rows: 3, columns: 2, md_path: 'private-path' } } },
    { type: 'graph.node_completed', payload: { node: 'two', outputs: { summary: '复核完成' } } },
    { type: 'run.completed', payload: {} },
  ]).map((e, i) => ({ ...e, runId: id, eventId: String(i), seq: i + 1 })) : [],
  snapshot: id && { id, mode: 'graph', goal: '核对报表', workspace_id: 'ws-original',
    graph: { nodes: [{ id: 'one', skill: 'csv-insight' }, { id: 'two', skill: 'review' }], edges: [{ from: 'one', to: 'two' }] } },
}) }));
vi.mock('../../components/dag/AgentDag', () => ({ AgentDag: ({ edges }: { edges: unknown }) => <output>{JSON.stringify(edges)}</output> }));

let root: Root, el: HTMLDivElement;
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  el = document.body.appendChild(document.createElement('div'));
  root = createRoot(el);
});
afterEach(async () => {
  await act(async () => root.unmount());
  el.remove();
  localStorage.clear();
  vi.unstubAllGlobals();
});

const render = (page: React.ReactNode, url = '/') => act(async () => root.render(<MemoryRouter initialEntries={[url]}>{page}</MemoryRouter>));
const click = (label: string) => act(async () => {
  const button = [...el.querySelectorAll('button')].find(b => b.textContent?.trim() === label);
  expect(button, label).toBeTruthy();
  button!.click();
});
const input = (node: HTMLTextAreaElement, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(node, value);
  node.dispatchEvent(new Event('input', { bubbles: true }));
});

it('回溯直达旧提问时能读到标题并返回对话，不用原地翻找历史', async () => {
  calls.getRunCheckpoints.mockResolvedValueOnce({ items: [], source: { id: 'oldrun', session_id: 'oldchat', goal: '旧对话里的提问' } });
  await render(<TimeTravelPage />, '/time-travel?run=oldrun');
  expect(el.querySelector('h2')?.textContent).toBe('旧对话里的提问');
  expect(el.querySelector('a[href="/chat?session=oldchat&run=oldrun"]')).toBeTruthy();
});

it('回溯入口可以继续读取被分页截断的提问，不把中间一轮当成会话标题', async () => {
  const last = { id: 'last', session_id: 'review', goal: '中间一轮', mode: 'free', status: 'completed', created_at: '2026-12-30' };
  vi.mocked(api.listRuns).mockResolvedValueOnce({ items: [last], total: 2, sessions: { review: { title: '最初的问题', count: 2 } } })
    .mockResolvedValueOnce({ items: [{ ...last, id: 'early', goal: '最初的问题', created_at: '2026-12-21' }], total: 2 });
  await render(<TimeTravelPage />, '/time-travel');
  expect(el.textContent).toContain('最初的问题');
  await click('chat.moreSessions');
  expect(el.textContent).not.toContain('chat.moreSessions');
  const topic = [...el.querySelectorAll('button')].find(b => b.textContent?.includes('最初的问题'));
  await act(async () => topic!.click());
  expect(el.textContent).toContain('中间一轮');
  expect(el.textContent).toContain('最初的问题');
});

it('读取钩子配置失败时先重试，不从空配置覆盖原内容，保存失败保留编辑稿', async () => {
  calls.getHooks.mockRejectedValueOnce(new Error('无法连接到服务')).mockResolvedValue({ hooks: {} });
  await render(<HooksPage />);
  expect(calls.getHooks).toHaveBeenCalledOnce();
  expect(el.textContent).toContain('无法连接到服务');
  expect(el.textContent).not.toContain('hooks.add');
  await click('tasks.retry');
  expect(calls.getHooks).toHaveBeenCalledTimes(2);
  await click('hooks.add');
  const command = el.querySelector('input')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(command, '检查命令');
    command.dispatchEvent(new Event('input', { bubbles: true }));
  });
  calls.saveHooks.mockRejectedValueOnce(new Error('无法保存'));
  await click('hooks.saveEntry');
  expect(calls.saveHooks).toHaveBeenCalledTimes(1);
  expect(el.textContent).toContain('无法保存');
  expect(el.querySelector('input')?.value).toBe('检查命令');
  await click('hooks.saveEntry');
  expect(calls.saveHooks).toHaveBeenCalledTimes(2);
  expect(el.querySelector('input')).toBeNull();
  expect(el.textContent).toContain('检查命令');
});

it('进入技能创建不建空白草稿，首次发送才开一个会话，准备好后只有一处预览和保存，生成中不能误存旧稿', async () => {
  await render(<StrictMode><Routes><Route path="/skill-builder/:sessionId?" element={<SkillBuilderPage />} /></Routes></StrictMode>, '/skill-builder');
  expect(calls.createBuilderSession).not.toHaveBeenCalled();
  expect(el.textContent?.match(/skillbuilder.fieldName/g)).toHaveLength(1);
  const area = el.querySelector('textarea')!;
  await input(area, '创建纪要处理技能');
  expect(calls.createBuilderSession).not.toHaveBeenCalled();
  const draft = { name: 'notes', description: '总结访谈', executionMode: 'llm_only' };
  calls.sendBuilderMessage.mockResolvedValueOnce({ draft, draftFilledFields: ['name', 'description', 'execution_mode', 'input_schema', 'output_schema', 'tags'], readyToPreview: true });
  await click('skillbuilder.send');
  expect(calls.createBuilderSession).toHaveBeenCalledOnce();
  expect(calls.sendBuilderMessage).toHaveBeenCalledWith('builder', '创建纪要处理技能');
  expect(calls.sendBuilderMessage).toHaveBeenCalledOnce();
  const buttons = (key: string) => [...el.querySelectorAll('button')].filter(x => x.textContent?.trim() === key);
  expect(buttons('skillbuilder.preview')).toHaveLength(1);
  expect(buttons('skillbuilder.submit')).toHaveLength(1);
  expect(buttons('skillbuilder.submit')[0].disabled).toBe(false);
  await input(area, '加一个输出条件');
  calls.sendBuilderMessage.mockReturnValueOnce(new Promise(() => {}));
  await click('skillbuilder.send');
  expect(calls.createBuilderSession).toHaveBeenCalledOnce();
  expect(buttons('skillbuilder.submit')[0].disabled).toBe(true);
  expect(buttons('skillbuilder.preview')[0].disabled).toBe(true);
});

it('旧技能草稿未读到时不提交空内容，可重试恢复原草稿', async () => {
  calls.getBuilderSession.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({
    draft: { name: 'existing', description: '已有草稿' }, draftFilledFields: ['name', 'description'],
    conversation: [{ role: 'user', content: '保留之前的要求' }],
  });
  await render(<Routes><Route path="/skill-builder/:sessionId" element={<SkillBuilderPage />} /></Routes>, '/skill-builder/draft1');
  expect(calls.getBuilderSession).toHaveBeenCalledWith('draft1');
  expect(el.querySelector('[role=alert]')?.textContent).toContain('offline');
  const area = el.querySelector('textarea')!;
  await input(area, '新的要求');
  await click('skillbuilder.send');
  expect(calls.sendBuilderMessage).not.toHaveBeenCalled();
  await click('tasks.retry');
  expect(el.textContent).toContain('保留之前的要求');
  expect(area.value).toBe('新的要求');
  expect(calls.createBuilderSession).not.toHaveBeenCalled();
});

it('技能创建时输入法确认不提交，发送失败后保留原文且不留重复的发送气泡', async () => {
  await render(<SkillBuilderPage />);
  expect(el.textContent).toContain('skillbuilder.welcomeMessage');
  const area = el.querySelector('textarea')!;
  await input(area, '整理新技能的说明');
  calls.sendBuilderMessage.mockRejectedValue(new Error('连接中断'));
  await act(async () => { area.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, isComposing: true })); });
  expect(calls.sendBuilderMessage).not.toHaveBeenCalled();
  await click('skillbuilder.send');
  expect(calls.sendBuilderMessage).toHaveBeenCalledWith('builder', '整理新技能的说明');
  expect(area.value).toBe('整理新技能的说明');
  expect(el.textContent).toContain('连接中断');
  expect(el.textContent?.match(/整理新技能的说明/g)?.length ?? 0).toBeLessThanOrEqual(1);
});

it('工作流校验只适用于提交校验时的内容，编辑后旧结果不可标记新草稿有效', async () => {
  await render(<WorkflowPage />);
  const area = el.querySelector('textarea')!;
  await input(area, 'name: first');
  let finish!: (v: unknown) => void;
  calls.validateGraph.mockReturnValueOnce(new Promise(r => { finish = r; }));
  await click('workflow.validate');
  expect(calls.validateGraph).toHaveBeenCalledWith('name: first');
  await input(area, 'name: second');
  await act(async () => finish({ ok: true, issues: [], topoOrder: [] }));
  expect(el.textContent).not.toContain('workflow.validateOk');
  calls.validateGraph.mockResolvedValueOnce({ ok: true, issues: [] });
  await click('workflow.validate');
  expect(el.textContent).toContain('workflow.validateOk');
  await input(area, 'name: third');
  expect(el.textContent).not.toContain('workflow.validateOk');
});

it('旧版内置示例自动更新，网页摘要直接填网址，拒绝无效地址且按输入运行', async () => {
  const old = workflow['workflow.defaultYaml'].replace('nodes.read.outputs.content', 'nodes.read.outputs.text');
  localStorage.setItem('coral.graph.draft', old);
  await render(<WorkflowPage />);
  expect(el.querySelector('textarea')?.value).toContain('nodes.read.outputs.content');
  const url = el.querySelector<HTMLInputElement>('input[type="url"]')!;
  const change = (value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(url, value);
    url.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await change('不是网址');
  await click('workflow.runGraph');
  expect(el.textContent).toContain('workflow.urlInvalid');
  expect(calls.createGraphRun).not.toHaveBeenCalled();
  await change('https://example.org/brief');
  calls.createGraphRun.mockResolvedValueOnce({ runId: 'live' });
  await click('workflow.runGraph');
  expect(calls.createGraphRun).toHaveBeenCalledWith(expect.objectContaining({ input: { url: 'https://example.org/brief' } }));
});

it('自己改过的工作流即便含旧版字段也不覆盖，保留自定义参数入口', async () => {
  const edited = 'name: mine\nnodes: []\n# nodes.read.outputs.text';
  localStorage.setItem('coral.graph.draft', edited);
  await render(<WorkflowPage />);
  expect(el.querySelector('textarea')!.value).toBe(edited);
  expect(el.querySelectorAll('textarea')).toHaveLength(2);
  expect(el.querySelector('input[type=url]')).toBeNull();
});

it('工作流不接受非对象输入，运行后按服务端的依赖连线，完成后不再显示取消和连接中', async () => {
  await render(<WorkflowPage />);
  const yaml = el.querySelector('textarea')!;
  await input(yaml, 'name: check\nnodes:\n - id: one\n - id: two');
  const payload = el.querySelectorAll('textarea')[1];
  await input(payload, '[1, 2]');
  calls.createGraphRun.mockResolvedValue({ runId: 'live' });
  await click('workflow.runGraph');
  expect(calls.createGraphRun).not.toHaveBeenCalled();
  expect(el.textContent).toContain('workflow.errRunInputJson');
  await input(payload, '{"n":2}');
  await click('workflow.runGraph');
  expect(calls.createGraphRun).toHaveBeenCalledWith(expect.objectContaining({ input: { n: 2 }, requestKey: expect.any(String) }));
  expect(el.querySelector('output')?.textContent).toBe('[{"from":"one","to":"two"}]');
  expect(el.textContent).not.toContain('workflow.cancel');
  expect(el.textContent).not.toContain('workflow.connecting');
});

it('重开已完成工作流可直接下载产物，使用运行时的工作区，草稿不混入历史', async () => {
  localStorage.setItem('coral.graph.draft', 'name: next');
  localStorage.setItem('coral.graph.workspaceId', 'ws-next');
  await render(<WorkflowPage />, '/workflows?run=previous');
  expect(el.textContent).toContain('核对报表');
  expect(el.querySelector('output')?.textContent).toContain('two');
  const file = el.querySelector<HTMLAnchorElement>('a[download]')!;
  expect(file?.textContent).toContain('第一份.md');
  const url = new URL(file.href, 'http://localhost');
  expect(url.pathname).toBe('/api/workspaces/ws-original/raw');
  expect(url.searchParams.get('path')).toBe('交付/第一份.md');
  expect(url.searchParams.get('download')).toBe('1');
  expect(el.textContent).not.toContain('private-path');
  expect(el.querySelector('textarea')).toBeNull();
  expect(localStorage.getItem('coral.graph.draft')).toBe('name: next');
  expect(calls.createGraphRun).not.toHaveBeenCalled();
});

it('并行节点的另一项先获批，保留待审参数，清空或输入数组不会默默照原参数执行', async () => {
  await render(<WorkflowPage />, '/workflows?run=parallel');
  const area = el.querySelector('textarea')!;
  expect(area?.value).toContain('first.csv');
  expect(el.textContent).toContain('tasks.statusWaitingHuman');
  expect(el.textContent).not.toContain('workflow.runGraph');
  for (const invalid of ['', '[]']) {
    await input(area, invalid);
    expect(area.value).toBe(invalid);
    await click('workflow.approve');
    expect(el.querySelector('[role=alert]')?.textContent).toContain('workflow.errParamJson');
    expect(calls.resolveApproval).not.toHaveBeenCalled();
  }
  await input(area, '{"path":"correct.csv"}');
  await click('workflow.approve');
  expect(calls.resolveApproval).toHaveBeenCalledWith('parallel', 'a', true, { path: 'correct.csv' }, undefined);
  expect(calls.resolveApproval).toHaveBeenCalledOnce();
});

const checkpoint = (seq: number) => ({ items: [{ seq, kind: 'step', label: '记录', createdAt: '2026-12-31', preview: [] }] });
it('从对话直达指定运行的存档，创建分支后可以打开新会话', async () => {
  calls.getRunCheckpoints.mockResolvedValueOnce(checkpoint(17));
  calls.forkRun.mockResolvedValueOnce({ sessionId: 'branch', runId: 'new' });
  await render(<TimeTravelPage />, '/time-travel?run=task1');
  expect(api.listRuns).toHaveBeenCalledOnce();
  expect(calls.getRunCheckpoints).toHaveBeenCalledWith('task1');
  const point = [...el.querySelectorAll('span')].find(x => x.textContent === '#17');
  expect(point).toBeTruthy();
  await act(async () => point!.click());
  await click('timetravel.forkButton');
  expect(calls.forkRun).toHaveBeenCalledWith('task1', 17, undefined);
  expect(el.textContent).toContain('timetravel.forkOk');
  expect(el.querySelector('a[href="/chat?session=branch&run=new"]')).toBeTruthy();
});

it('创建分支时切到其他任务，迟到的结果不混入新任务', async () => {
  calls.getRunCheckpoints.mockResolvedValueOnce(checkpoint(4)).mockResolvedValueOnce(checkpoint(8));
  let finish!: (v: unknown) => void;
  calls.forkRun.mockReturnValueOnce(new Promise(r => { finish = r; }));
  await render(<><Link to="?run=task1" id="next">切换任务</Link><TimeTravelPage /></>, '/time-travel?run=task0');
  await act(async () => [...el.querySelectorAll('span')].find(x => x.textContent === '#4')!.click());
  await click('timetravel.forkButton');
  expect(calls.forkRun).toHaveBeenCalledWith('task0', 4, undefined);
  await act(async () => el.querySelector<HTMLAnchorElement>('#next')!.click());
  expect(el.textContent).toContain('#8');
  await act(async () => finish({ sessionId: 'branch', runId: 'fork0' }));
  expect(el.textContent).not.toContain('timetravel.forkOk');
  expect(el.querySelector('a[href*="run=fork0"]')).toBeNull();
});

it('读取存档失败时不显示空历史，可重试，不允许在错误的轮次上操作', async () => {
  calls.getRunCheckpoints.mockRejectedValueOnce(new Error('offline'));
  await render(<TimeTravelPage />, '/time-travel?run=task0');
  expect(api.listRuns).toHaveBeenCalledOnce();
  expect(calls.getRunCheckpoints).toHaveBeenCalledWith('task0');
  expect(el.querySelector('[role=alert]')?.textContent).toContain('timetravel.checkpointsFailed');
  expect(el.textContent).not.toContain('timetravel.noCheckpoints');
  calls.getRunCheckpoints.mockResolvedValueOnce(checkpoint(5));
  await click('tasks.retry');
  expect(el.textContent).toContain('#5');
  expect(calls.forkRun).not.toHaveBeenCalled();
});
