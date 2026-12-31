// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import ChatPage from '../ChatPage';
import { api } from '../../api/client';
const { createRun, injectRunInput } = vi.hoisted(() => ({
  createRun: vi.fn(async () => ({ runId: 'replacement', sessionId: 'new-session' })),
  injectRunInput: vi.fn(async () => ({ ok: true })),
}));

vi.mock('../../api/client', () => {
  const rows = [
    { id: 'live', status: 'running', created_at: '2026-02-02', goal: '**保留输入**' },
    { id: 'past', status: 'completed', created_at: '2026-02-01', goal: '历史提问', final_content: '## 统计表\n\n|项目|数值|\n|---|---:|\n|比例|**67.89%**|' },
  ].map(row => ({ ...row, session_id: 'thread' }));
  return { api: {
    createRun, injectRunInput,
    listRuns: vi.fn(async () => ({ items: rows, supportsFollowUp: true })),
    getRun: async (id: string) => ({ run: rows.find(row => row.id === id),
      // 历史事件带上 eventId（服务端每条事件都有；回看汇报的条目用它做 key）
      events: id === 'past' ? [{ eventId: 'past-1', seq: 1, type: 'loop.progress_report', payload: { text: '上一轮汇报' } }] : [] }),
    listWorkspaces: async () => ({ items: [] }),
    commands: async () => ({ items: [] }),
    sessionArtifacts: async () => ({ byRun: {} }),
    getSessionContextUsage: async () => ({}),
  } };
});
vi.mock('../../i18n', () => ({ useI18n: () => ({ t: (key: string) => key }) }));

class Stream {
  static live: Stream;
  onmessage?: (event: { data: string }) => void;
  constructor(url: string) { if (url === '/api/runs/live/stream') Stream.live = this; }
  close() {}
}
let mount: HTMLDivElement;
let root: Root;
beforeEach(async () => {
  vi.clearAllMocks();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('EventSource', Stream);
  mount = document.body.appendChild(document.createElement('div'));
  root = createRoot(mount);
  await act(async () => root.render(<MemoryRouter><ChatPage /></MemoryRouter>));
});
afterEach(async () => {
  vi.useRealTimers();
  await act(async () => root.unmount());
  mount.remove();
  localStorage.clear();
  vi.unstubAllGlobals();
});

async function emit(seq: number, type: string, payload: object, agentId = 'main') {
  const data = JSON.stringify({ eventId: String(seq), seq, type, runId: 'live', payload, agentId });
  await act(async () => Stream.live.onmessage!({ data }));
}

it('用量折叠在任务详情里，终态采用主任务的实际合计，子代理不能覆盖', async () => {
  await emit(1, 'loop.step_started', { tokenBudget: 9000, tokensIn: 10, tokensOut: 20 });
  await emit(2, 'run.usage', { tokensIn: 300, tokensOut: 42, costUsd: null });
  await emit(3, 'run.usage', { tokensIn: 2, tokensOut: 3, costUsd: 7 }, 'sub-1');
  await emit(4, 'run.completed', { finalContentPreview: '完成正文' });
  expect(mount.textContent).toContain('完成正文');
  const usage = mount.querySelector<HTMLDetailsElement>('.run-usage');
  expect(usage?.open).toBe(false);
  expect(usage?.textContent).toContain('342');
  expect(usage?.textContent).toContain('chat.costNone');
  expect(usage?.textContent).toContain('chat.eventCount');
  expect(mount.querySelector('.chat-scroll')?.textContent).not.toContain('chat.eventCount');
});

it('运行时默认折叠细节，只用真实计划标示进度，完成后复用入口只对应已交付轮次', async () => {
  await emit(1, 'todo.updated', { todos: [{ content: '读取清单', status: 'completed' }, { content: '核对上周结论', status: 'in_progress' }] });
  const turn = mount.querySelector('[data-turn="live"]')!;
  expect(turn.querySelector('.run-current')?.textContent).toContain('核对上周结论');
  expect(turn.querySelector('progress')?.value).toBe(1);
  expect(turn.querySelector('progress')?.max).toBe(2);
  const process = turn.querySelector<HTMLButtonElement>('.process-toggle')!;
  expect(process.getAttribute('aria-expanded')).toBe('false');
  await act(async () => process.click());
  expect(process.getAttribute('aria-expanded')).toBe('true');
  expect(turn.textContent).not.toContain('chat.saveSkill');
  await emit(2, 'run.completed', { endReason: 'final_answer', finalContentPreview: '核对结论' });
  expect(turn.textContent).toContain('核对结论');
  expect(turn.querySelector('.process-toggle')?.getAttribute('aria-expanded')).toBe('false');
  expect(turn.textContent).toContain('chat.saveSkill');
  expect(turn.textContent).toContain('repeat.title');
  expect(turn.querySelector('progress')).toBeNull();
});

it('未产生约定文件时明确提示，不能以模型声称已保存代替交付，也不提供复用', async () => {
  await emit(1, 'run.completed', { finalContentPreview: '已写入会议纪要', endReason: 'delivery_missing' });
  const turn = mount.querySelector('[data-turn="live"]')!;
  expect(turn.textContent).toContain('已写入会议纪要');
  expect(turn.querySelector('.turn-identity')?.textContent).toContain('chat.partial');
  expect(turn.querySelector('[role=alert]')?.textContent).toContain('chat.deliveryMissing');
  expect(turn.textContent).not.toContain('chat.saveSkill');
  expect(turn.textContent).not.toContain('chat.finalAnswer');
});

it('写入未获同意时告诉用户文件未改动，不标为交付成功', async () => {
  await emit(1, 'run.completed', { finalContentPreview: '保留原件', endReason: 'write_declined' });
  const turn = mount.querySelector('[data-turn="live"]')!;
  expect(turn.textContent).toContain('保留原件');
  expect(turn.querySelector('.turn-identity')?.textContent).toContain('chat.writeDeclined');
  expect(turn.querySelector('.delivery-warning')?.textContent).toContain('chat.declinedNotice');
  expect(turn.querySelector('[role=alert]')).toBeNull();
  expect(turn.textContent).not.toContain('chat.saveSkill');
});

it('验证未通过时保留原文及检查结果，不标为已完成', async () => {
  await emit(1, 'run.verified', { passed: false, passedCount: 0, totalCount: 1, results: [{ line: '需包含完整日期', pass: false }] });
  await emit(2, 'run.completed', { finalContentPreview: '原文保留' });
  const turn = mount.querySelector('[data-turn="live"]')!;
  expect(turn.textContent).toContain('原文保留');
  expect(turn.querySelector('.turn-identity')?.textContent).toContain('chat.partial');
  expect(turn.textContent).not.toContain('repeat.title');
  expect(mount.textContent).toContain('需包含完整日期');
});

it('修改后的要求有直达上一版本的链接，普通续接不提供版本入口', async () => {
  const turn = mount.querySelector('[data-turn="live"]')!;
  expect(turn.querySelector('a[href*="?run="]')).toBeNull();
  await emit(1, 'run.created', { followUp: 'revise', forkFrom: 'r_source' });
  expect(turn.textContent).toContain('chat.revision');
  expect(turn.querySelector('a[href="/chat?run=r_source"]')?.textContent).toBe('chat.previousVersion');
});

it('验证和汇报通知单独占行，汇报不打断任务，终态只展示一份整合答案', async () => {
  await emit(1, 'run.verified', { passed: true, passedCount: 4, totalCount: 4, results: [] });
  const report = Array.from(mount.querySelectorAll('button')).find(b => b.textContent === 'chat.reportNow')!;
  await act(async () => report.click());
  expect(mount.textContent).toContain('chat.verifyTitle');
  expect(mount.textContent).toContain('chat.reportNowSent');
  const row = mount.querySelector('textarea')!.parentElement!;
  expect(row.textContent).not.toContain('chat.verifyTitle');
  expect(row.textContent).not.toContain('chat.reportNowSent');
  expect(injectRunInput).toHaveBeenCalledWith('live', '', true);
  await emit(2, 'loop.progress_report', { text: '阶段第一项', step: 1 });
  expect(mount.textContent).toContain('阶段第一项');
  expect(mount.textContent).not.toContain('chat.reportNowSent');
  expect(mount.textContent).toContain('chat.inProgress');
  await emit(3, 'run.completed', { finalContentPreview: '最终汇总两项' });
  expect(mount.textContent).toContain('chat.finalAnswer');
  expect(mount.querySelector('aside.history-pane')?.textContent).toContain('chat.statusCompleted');
  expect(mount.textContent).toContain('最终汇总两项');
  expect(mount.querySelector('.fold[inert] .markdown')?.textContent).toContain('阶段第一项');
});

it('等待回执时防止重复请求，阶段汇报先到时迟到的回执不重新展示排队提示', async () => {
  const report = Array.from(mount.querySelectorAll('button')).find(b => b.textContent === 'chat.reportNow')!;
  let resolve!: (result: { ok: boolean }) => void;
  injectRunInput.mockReturnValueOnce(new Promise(r => { resolve = r; }));
  await act(async () => report.click());
  expect(injectRunInput).toHaveBeenCalledOnce();
  expect(report.disabled).toBe(true);
  expect(mount.textContent).not.toContain('chat.reportNowSent');
  await act(async () => report.click());
  expect(injectRunInput).toHaveBeenCalledOnce();
  await emit(1, 'run.report_requested', {});
  expect(mount.textContent).toContain('chat.reportNowSent');
  await emit(2, 'loop.progress_report', { text: '首份汇报', step: 1 });
  await act(async () => resolve({ ok: true }));
  expect(mount.textContent).toContain('首份汇报');
  expect(mount.textContent).not.toContain('chat.reportNowSent');
  expect(report.disabled).toBe(false);
  await act(async () => report.click());
  expect(injectRunInput).toHaveBeenCalledTimes(2);
  expect(mount.textContent).toContain('chat.reportNowSent');
  await emit(3, 'run.completed', { finalContentPreview: '直接完成' });
  expect(mount.textContent).toContain('直接完成');
  expect(mount.textContent).not.toContain('chat.reportNowSent');
});

it('长回答从流式输出等到全文时，原来正在读的正文不清空，草稿不能冒充最终答案', async () => {
  const draft = '正文段落'.repeat(150) + '记录尾段';
  await emit(1, 'loop.delta', { step: 1, delta: draft });
  const answer = () => Array.from(mount.querySelectorAll('.chat-bubble-ai .markdown')).at(-1);
  expect(answer()?.textContent).toContain('记录尾段');
  let finish!: (value: any) => void;
  vi.mocked(api.listRuns).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  await emit(2, 'run.completed', { finalContentPreview: draft.slice(0, 500) });
  expect(mount.textContent).toContain('chat.pendingFullAnswer');
  expect(mount.textContent).not.toContain('chat.finalAnswer');
  expect(answer()?.textContent).toContain('记录尾段');
  expect(answer()?.closest('.chat-bubble-ai')?.querySelector('.reply-actions')).toBeNull();
  await act(async () => finish({ items: [
    { id: 'live', status: 'completed', goal: '整理', final_content: draft + '已整理' },
  ] }));
  expect(answer()?.textContent).toContain('记录尾段已整理');
  expect(mount.textContent?.match(/记录尾段/g)).toHaveLength(1);
  expect(answer()?.closest('.chat-bubble-ai')?.querySelector('.reply-actions')).toBeTruthy();
});

it('流式过程中发生网络错误保留已读草稿并标明未完成', async () => {
  await emit(1, 'loop.delta', { step: 1, delta: '保留到断线前这一句' });
  expect(mount.textContent).toContain('保留到断线前这一句');
  await emit(2, 'run.failed', { error: 'connection reset' });
  expect(mount.textContent).toContain('chat.failedReason');
  expect(mount.textContent).toContain('保留到断线前这一句');
  expect(mount.textContent).toContain('chat.partial');
  expect(mount.textContent).not.toContain('chat.finalAnswer');
});

it('全文刷新失败保留前文，500 字预览不能冒充完整回答，重试后可以复制全文', async () => {
  const preview = '已确认'.repeat(166) + '材料';
  expect(preview.length).toBe(500);
  expect(mount.querySelector('[data-turn="past"]')?.textContent).toContain('历史提问');
  vi.mocked(api.listRuns).mockRejectedValueOnce(new Error('offline'));
  await emit(1, 'run.completed', { finalContentPreview: preview });
  expect(mount.querySelector('[data-turn="past"]')?.textContent).toContain('历史提问');
  expect(mount.textContent).not.toContain('chat.finalAnswer');
  expect(mount.textContent).toContain('chat.threadFailed');
  const retry = Array.from(mount.querySelectorAll('button')).find(b => b.textContent === 'tasks.retry');
  vi.mocked(api.listRuns).mockResolvedValueOnce({ items: [
    { id: 'live', status: 'completed', goal: '问题', final_content: preview + '完整回答的尾部' },
  ] });
  await act(async () => retry!.click());
  expect(mount.textContent).toContain('完整回答的尾部');
  expect(mount.textContent).not.toContain('chat.threadFailed');
  expect(mount.querySelector('.reply-actions')).not.toBeNull();
});

it('任务因预算限制结束且没有正文时仍可继续，排队消息不抢先执行', async () => {
  const area = mount.querySelector('textarea')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(area, '排队消息');
    area.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => { area.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
  const queue = Array.from(mount.querySelectorAll('button')).find(b => b.textContent === 'chat.injectQueue')!;
  await act(async () => queue.click());
  expect(mount.textContent).toContain('chat.queuedWaiting');
  await emit(1, 'run.budget_exceeded', {});
  await emit(2, 'run.completed', { finalContentPreview: '' });
  expect(createRun).not.toHaveBeenCalled();
  expect(mount.textContent).toContain('chat.budgetExceeded');
  expect(mount.textContent).toContain('chat.continueRun');
  expect(mount.textContent).toContain('chat.queuedWaiting');
});

it('暂停保留流式回答，继续任务带上准确来源', async () => {
  await emit(1, 'loop.delta', { step: 1, delta: '已经完成第一段' });
  expect(mount.textContent).toContain('已经完成第一段');
  await emit(2, 'run.cancelled', { reason: 'user_cancelled' });
  expect(mount.querySelector('aside.history-pane')?.textContent).toContain('chat.statusCancelled');
  expect(mount.textContent).toContain('已经完成第一段');
  expect(mount.textContent).toContain('chat.paused');
  const resume = Array.from(mount.querySelectorAll('button')).find(b => b.textContent === 'chat.continueRun')!;
  await act(async () => resume.click());
  expect(createRun).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'thread', followUp: { runId: 'live', action: 'continue' } }));
});

it('修改气泡在提交前不中断，确认后将新要求与原任务一同发送', async () => {
  const edits = mount.querySelectorAll<HTMLButtonElement>('button[title="chat.editPrompt"]');
  expect(edits).toHaveLength(2);
  await act(async () => edits[1].click());
  const input = mount.querySelector<HTMLTextAreaElement>('textarea[aria-label="chat.editPrompt"]')!;
  expect(input.value).toBe('**保留输入**');
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, '修订后的请求');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  expect(createRun).not.toHaveBeenCalled();
  const send = Array.from(mount.querySelectorAll('button')).find(b => b.textContent === 'chat.applyEdit')!;
  await act(async () => send.click());
  expect(createRun).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'thread', goal: '修订后的请求', followUp: { runId: 'live', action: 'revise' } }));
});

it('上一轮汇报可在历史执行过程里回看', async () => {
  expect(mount.textContent).not.toContain('上一轮汇报');
  const past = Array.from(mount.querySelectorAll('button')).find(b => b.textContent?.includes('chat.executionProcess'))!;
  await act(async () => past.click());
  expect(mount.textContent).toContain('上一轮汇报');
  expect(mount.querySelector('[data-turn="past"] a[href="/time-travel?run=past"]')).toBeTruthy();
});

it('历史回答渲染标题和表格，用户输入保留原文', () => {
  expect(mount.textContent).toContain('67.89%');
  expect(mount.textContent).toContain('**保留输入**');
  expect(mount.querySelector('.chat-bubble-ai h2')?.textContent).toBe('统计表');
  expect(mount.querySelector('tbody td strong')?.textContent).toBe('67.89%');
});

it('紧贴汉字的比较符号和中文标点可加粗，行内代码不改写', async () => {
  await emit(1, 'run.completed', { finalContentPreview: '比例**≥80%**，依据**《公报》**核算。\n\n`比例**≥80%**`' });
  const answer = mount.querySelectorAll('.markdown')[1];
  expect(answer.querySelector('code')?.textContent).toBe('比例**≥80%**');
  expect(Array.from(answer.querySelectorAll('strong'), s => s.textContent)).toEqual(['≥80%', '《公报》']);
});

it('正在生成指定文件时保留说明并收起源码，收到交付回执才可下载，终答不重复铺开', async () => {
  const turn = mount.querySelector('[data-turn="live"]')!;
  const text = '邀请函已排版。\n\n```html\n<html><body>内容</body></html>\n```';
  await emit(1, 'run.started', { requestedFile: '邀请函.html' });
  await emit(2, 'loop.delta', { step: 1, delta: text.slice(0, -3) });
  expect(turn.textContent).toContain('邀请函已排版。');
  expect(turn.querySelector('.run-current')?.textContent).toContain('chat.writingFile');
  expect(turn.querySelector('pre')).toBeNull();
  expect(turn.querySelector('a[download]')).toBeNull();
  await emit(3, 'artifact', { rel: '邀请函.html', action: 'download' });
  await emit(4, 'run.completed', { endReason: 'final_answer', finalContentPreview: text });
  expect(turn.querySelector('a[download]')?.getAttribute('href')).toBe('/api/runs/live/download');
  expect(turn.querySelector('.run-current')).toBeNull();
  expect(turn.textContent).toContain('邀请函已排版。');
  expect(turn.querySelector('pre')).toBeNull();
});

it('文件没有生成完整时仍保留原文，不能提供残缺下载', async () => {
  const turn = mount.querySelector('[data-turn="live"]')!;
  const text = '```html\n<html><body>不完整';
  await emit(1, 'run.started', { requestedFile: '邀请函.html' });
  await emit(2, 'loop.delta', { step: 1, delta: text });
  expect(turn.querySelector('pre')).toBeNull();
  await emit(3, 'run.completed', { endReason: 'delivery_missing', finalContentPreview: text });
  expect(turn.querySelector('pre')?.textContent).toContain('不完整');
  expect(turn.querySelector('a[download]')).toBeNull();
});

it('流式代码块保留缩进，完成后换成有列表和可点击来源的回答', async () => {
  await emit(1, 'loop.delta', { delta: '```py\n  print(1)' });
  expect(mount.textContent).toContain('print(1)');
  expect(mount.querySelector('pre code.language-py')?.textContent?.trimEnd()).toBe('  print(1)');
  await emit(2, 'run.completed', { finalContentPreview: '- **结论**\n- https://example.org/' });
  expect(mount.textContent).toContain('结论');
  expect(mount.textContent).not.toContain('print(1)');
  expect(mount.querySelector('li strong')?.textContent).toBe('结论');
  expect(mount.querySelector('li a')?.getAttribute('href')).toBe('https://example.org/');
});

it('逐字渐显保留组合字符和 Markdown 结构，新增文字不重播已有文字', async () => {
  const animate = vi.fn();
  const previous = HTMLElement.prototype.animate;
  HTMLElement.prototype.animate = animate;
  // 时钟钉在一个"加上 30 再减回来不精确"的浮点数上（100.7 + 30 − 100.7 ≠ 30）：
  // 延迟要是用"下一个时刻 − 现在"算出来的，这里就会得到 29.999…；按步长累加才不会随机器波动
  const nowSpy = vi.spyOn(performance, 'now').mockReturnValue(100.7);
  try {
    await emit(1, 'loop.delta', { delta: '**中文**👩‍💻' });
    expect(mount.querySelector('.markdown-streaming strong')?.textContent).toBe('中文');
    const delays = () => animate.mock.calls.filter(([frames]) => frames[0]?.filter === 'blur(6px)').map(([, options]) => options.delay);
    expect(delays()).toEqual([0, 30, 60]);
    await emit(2, 'loop.delta', { delta: '。' });
    expect(delays()).toHaveLength(4);
    expect(delays()[3]).toBe(60); // 没积压时接在上一批后面出场
  } finally { nowSpy.mockRestore(); HTMLElement.prototype.animate = previous; }
});

it('逐字渐显不积压：一批新字再多也在 300 毫秒内放完（实测模型每秒写 200～400 字，按每字 30 毫秒要放到十倍之后）', async () => {
  const animate = vi.fn();
  const previous = HTMLElement.prototype.animate;
  HTMLElement.prototype.animate = animate;
  const nowSpy = vi.spyOn(performance, 'now').mockReturnValue(100.7);
  try {
    await emit(1, 'loop.delta', { delta: '字'.repeat(2000) });
    const delays = animate.mock.calls.filter(([frames]) => frames[0]?.filter === 'blur(6px)').map(([, options]) => options.delay);
    expect(delays).toHaveLength(2000); // 前提：每个字都排了出场
    expect(delays[0]).toBe(0);
    expect(Math.max(...delays)).toBeLessThanOrEqual(300); // 最后一个字 300 毫秒内出来（改之前是 59 970 毫秒）
    expect(delays[999]).toBeLessThanOrEqual(150); // 是匀着放，不是前面照旧 30 毫秒、只有最后几个被提前
  } finally { nowSpy.mockRestore(); HTMLElement.prototype.animate = previous; }
});

it('逐字渐显不积压：模型写得比放得快时，排队的字离"现在"最多约 0.25 秒，不会越积越多', async () => {
  const animate = vi.fn();
  const previous = HTMLElement.prototype.animate;
  HTMLElement.prototype.animate = animate;
  let clock = 100.7;
  const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => clock);
  try {
    // 每 100 毫秒来一批 50 个字（= 每秒 500 字，比实测还快），连来 12 批
    for (let batch = 0; batch < 12; batch++) {
      clock = 100.7 + batch * 100;
      await emit(batch + 1, 'loop.delta', { delta: '字'.repeat(50) });
    }
    const all = animate.mock.calls.filter(([frames]) => frames[0]?.filter === 'blur(6px)').map(([, options]) => options.delay);
    expect(all).toHaveLength(600); // 前提：每个字都排了出场
    const lastBatch = all.slice(-50);
    // 最后一批的出场时刻（相对那时的"现在"）：最多落后 250 + 300 毫秒。改之前队列每批往后推 1500 毫秒，这时已经排到 16 秒开外
    expect(Math.max(...lastBatch)).toBeLessThanOrEqual(550);
  } finally { nowSpy.mockRestore(); HTMLElement.prototype.animate = previous; }
});

it('不执行原始 HTML，不加载远程图片，危险协议不生成链接', async () => {
  await emit(1, 'run.completed', { finalContentPreview: '[正常](https://example.org/) [危险](javascript:alert) ![示意图](https://example.org/x) <img src=x onerror=alert(1)>' });
  expect(mount.textContent).toContain('危险');
  expect(mount.querySelectorAll('.chat-bubble-ai a[href]')).toHaveLength(1);
  expect(mount.querySelector('.chat-bubble-ai a')?.getAttribute('rel')).toContain('noreferrer');
  expect(mount.querySelector('.chat-bubble-ai img')).toBeNull();
});

it('复制保留 Markdown，成功提示精确显示 2.5 秒；点赞按回答独立保存', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  await emit(1, 'run.completed', { finalContentPreview: '**本轮内容**' });
  expect(mount.querySelector('.chat-bubble-ai strong:last-child')).not.toBeNull();
  const actions = mount.querySelectorAll('.reply-actions');
  expect(actions).toHaveLength(2);
  vi.useFakeTimers();
  const [copy, like] = actions[1].querySelectorAll('button');
  await act(async () => { copy.click(); like.click(); });
  expect(writeText).toHaveBeenCalledWith('**本轮内容**');
  expect(like.getAttribute('aria-pressed')).toBe('true');
  expect(localStorage.getItem('coral.like.live')).toBe('1');
  expect(actions[0].querySelector('[aria-pressed]')?.getAttribute('aria-pressed')).toBe('false');
  await act(async () => { await vi.advanceTimersByTimeAsync(2499); });
  expect(copy.title).toBe('chat.copied');
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(copy.title).toBe('chat.copy');
});

it('历史栏支持键盘调宽，执行记录在折叠时仍可完成过渡', async () => {
  expect(mount.textContent).toContain('历史提问');
  const handle = mount.querySelector<HTMLElement>('aside [role="separator"]')!;
  expect(handle).not.toBeNull();
  const width = Number(handle.getAttribute('aria-valuenow'));
  await act(async () => { handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })); });
  expect(Number(handle.getAttribute('aria-valuenow'))).toBeGreaterThan(width);
  const toggle = Array.from(mount.querySelectorAll('button')).find(b => b.textContent.includes('chat.viewProcess'))!;
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  await act(async () => toggle.click());
  expect(toggle.getAttribute('aria-expanded')).toBe('true');
  await act(async () => toggle.click());
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  expect(mount.querySelector('.fold[inert]')).not.toBeNull();
});
