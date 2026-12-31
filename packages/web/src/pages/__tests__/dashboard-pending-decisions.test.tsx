// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PendingDecisions, proposalTarget, questionTarget, fetchPending } from '../../components/PendingDecisions';
import { api } from '../../api/client';
import { zh } from '../../i18n/zh';
import { en } from '../../i18n/en';

/**
 * 控制台"等你拍板"（2026-12-25）：把等你审批 / 等你回答 / 等你裁决 / 触发器失败列在一处，各自链到能处理它的页面。
 * 一块没取到不拖累其余几块，并如实说哪一块没取到；一件事都没有时整块不显示。
 */

const { listPendingApprovals, listPendingQuestions, getEvolutionProposals, listAllTriggerExecutions } = vi.hoisted(() => ({
  listPendingApprovals: vi.fn(), listPendingQuestions: vi.fn(), getEvolutionProposals: vi.fn(), listAllTriggerExecutions: vi.fn(),
}));
vi.mock('../../api/client', () => ({ api: { listPendingApprovals, listPendingQuestions, getEvolutionProposals, listAllTriggerExecutions } }));
vi.mock('../../i18n', () => ({ useI18n: () => ({ t: (key: string, params?: Record<string, any>) => (params ? `${key} ${Object.values(params).join(',')}` : key) }) }));

const APPROVALS = [
  { runId: 'r1', kind: 'tool', approvalId: 'ap1', tool: 'fs_write', input: {} },
  { runId: 'r2', kind: 'node', approvalId: 'ap2', nodeId: 'n1' },
];
const QUESTIONS = [
  { runId: 'r3', goal: '整理周报', sessionId: 'sess_weekly', questionId: 'q1', question: '发给谁？', options: [], allowMultiple: false },
  { runId: 'r4', goal: '独立任务', sessionId: null, questionId: 'q2', question: '用哪种格式？', options: [], allowMultiple: false },
];
const PROPOSALS = [
  { id: 'p1', kind: 'skill_revision', skillName: 'alpha' },
  { id: 'p2', kind: 'profile_update' },
];
const FAILURES = [
  { id: 'x1', scheduleId: 'sch_1', triggerName: '每日巡检', firedAt: '2026-12-25T09:00:00.000Z', runId: null, status: 'failed', detail: '任务起不来：模拟' },
];

let mount: HTMLDivElement;
let root: Root;
async function render() {
  mount = document.body.appendChild(document.createElement('div'));
  root = createRoot(mount);
  await act(async () => root.render(<MemoryRouter><PendingDecisions /></MemoryRouter>));
  for (let i = 0; i < 4; i++) await act(async () => { await new Promise(r => setTimeout(r, 0)); });
}
beforeEach(async () => {
  vi.clearAllMocks();
  listPendingApprovals.mockResolvedValue({ items: APPROVALS });
  listPendingQuestions.mockResolvedValue({ items: QUESTIONS });
  getEvolutionProposals.mockResolvedValue({ items: PROPOSALS, pending: 2 });
  listAllTriggerExecutions.mockResolvedValue({ items: FAILURES });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  await render();
});
afterEach(async () => {
  await act(async () => root.unmount());
  mount.remove();
  vi.unstubAllGlobals();
});

const box = () => mount.querySelector('[data-testid="pending-decisions"]');
const section = (name: string) => mount.querySelector(`[data-testid="pending-${name}"]`);
const linksIn = (name: string) => [...section(name)!.querySelectorAll('a')].map(a => [a.getAttribute('href'), a.textContent]);

describe('四类事情列在一处，各自链到能处理它的页面', () => {
  it('审批 → 审批页；节点审批写明是节点', () => {
    expect(linksIn('approvals')).toEqual([['/approvals', 'fs_write'], ['/approvals', 'dashboard.pending.node']]);
  });

  it('同类操作按任务和目标文件区分，链接定位到指定审批，不展示正文', async () => {
    expect(section('approvals')!.textContent).toContain('fs_write');
    listPendingApprovals.mockResolvedValueOnce({ items: [
      { runId: 'r1', kind: 'tool', approvalId: 'ap A', tool: 'fs_write', goal: '整理交付物', file: '周报.md', input: { content: '私密正文' } },
    ] });
    await act(async () => root.render(<MemoryRouter key="with-goal"><PendingDecisions /></MemoryRouter>));
    const [href, text] = linksIn('approvals')[0];
    expect(href).toBe('/approvals?approval=ap+A');
    expect(text).toContain('整理交付物');
    expect(text).toContain('周报.md');
    expect(text).not.toContain('私密正文');
  });

  it('问题 → 那条对话（有会话带会话，没有就只带任务）；文字是问题 + 任务目标', () => {
    expect(linksIn('questions')).toEqual([
      ['/chat?session=sess_weekly&run=r3', '发给谁？（整理周报）'],
      ['/chat?run=r4', '用哪种格式？（独立任务）'],
    ]);
  });

  it('提议：技能类 → 技能页，画像 / 记忆类 → 设置页', () => {
    expect(linksIn('proposals')).toEqual([
      ['/skills', 'evo.kindRevision · alpha'],
      ['/settings', 'evo.kindProfile'],
    ]);
    expect(proposalTarget('skill_new')).toBe('/skills');
    expect(proposalTarget('memory_rewrite')).toBe('/settings');
    expect(questionTarget({ runId: 'r', sessionId: 's' })).toBe('/chat?session=s&run=r');
    expect(questionTarget({ runId: 'r', sessionId: null })).toBe('/chat?run=r');
  });

  it('触发器失败 → 连接器页；文字是触发器名字 + 原因', () => {
    expect(linksIn('failures')).toEqual([['/connectors?tab=triggers', '每日巡检：任务起不来：模拟']]);
  });

  it('标题上写着总数', () => {
    expect(box()!.querySelector('h2')!.textContent).toContain('7');
    expect(box()!.querySelector('h2')!.textContent).toContain('dashboard.pending.title');
  });

  it('只取失败这一种结果（不让成功的发射记录挤进来）', () => {
    expect(listAllTriggerExecutions).toHaveBeenCalledWith({ status: 'failed', limit: 5 });
  });
});

describe('空与缺', () => {
  it('一件事都没有 → 整块不显示', async () => {
    listPendingApprovals.mockResolvedValue({ items: [] });
    listPendingQuestions.mockResolvedValue({ items: [] });
    getEvolutionProposals.mockResolvedValue({ items: [] });
    listAllTriggerExecutions.mockResolvedValue({ items: [] });
    await act(async () => root.unmount());
    mount.remove();
    await render();
    expect(box()).toBeNull();
  });

  it('一块没取到 → 其余几块照常显示，并说哪一块没取到', async () => {
    listPendingQuestions.mockRejectedValue(new Error('接口 500'));
    await act(async () => root.unmount());
    mount.remove();
    await render();
    expect(section('questions')).toBeNull();
    expect(section('approvals')).toBeTruthy();
    expect(section('failures')).toBeTruthy();
    expect(mount.querySelector('[data-testid="pending-partial"]')!.textContent).toBe('dashboard.pending.partial dashboard.pending.questions');
  });

  it('只有没取到的那一块有事（其余都空）→ 仍然显示，并说哪一块没取到', async () => {
    listPendingApprovals.mockResolvedValue({ items: [] });
    getEvolutionProposals.mockResolvedValue({ items: [] });
    listAllTriggerExecutions.mockResolvedValue({ items: [] });
    listPendingQuestions.mockRejectedValue(new Error('接口 500'));
    await act(async () => root.unmount());
    mount.remove();
    await render();
    expect(box()).toBeTruthy();
    expect(mount.querySelector('[data-testid="pending-partial"]')).toBeTruthy();
  });

  it('超过 5 条的那块只列 5 条，并写明还有几条', async () => {
    listPendingApprovals.mockResolvedValue({ items: Array.from({ length: 8 }, (_, i) => ({ runId: `r${i}`, kind: 'tool', approvalId: `ap${i}`, tool: `tool_${i}` })) });
    await act(async () => root.unmount());
    mount.remove();
    await render();
    expect(section('approvals')!.querySelectorAll('a')).toHaveLength(5);
    expect(section('approvals')!.textContent).toContain('dashboard.pending.more 3');
  });

  it('中英文字典', () => {
    for (const key of ['dashboard.pending.title', 'dashboard.pending.approvals', 'dashboard.pending.questions', 'dashboard.pending.proposals', 'dashboard.pending.failures', 'dashboard.pending.more', 'dashboard.pending.partial', 'dashboard.pending.node']) {
      expect(zh[key], `zh ${key}`).toBeTruthy();
      expect(en[key], `en ${key}`).toBeTruthy();
    }
  });
});

describe('接口客户端缺了方法（或调用时同步抛错）', () => {
  // 真实出过的事：别的页面用例用的接口替身里没有这几个新方法，这一块一挂上页面就同步抛错，
  // 成了未处理的异常——整套测试每条都绿，退出码却是 1
  const without = async (name: string, run: () => Promise<void>) => {
    const original = (api as Record<string, unknown>)[name];
    (api as Record<string, unknown>)[name] = undefined;
    try { await run(); } finally { (api as Record<string, unknown>)[name] = original; }
  };

  it('取数：算那一块没取到、不抛出去；其余几块照常', async () => {
    await without('listPendingApprovals', async () => {
      const r = await fetchPending();
      expect(r.failed).toEqual(['approvals']);
      expect(r.questions).toHaveLength(2);
      expect(r.approvals).toEqual([]);
    });
  });

  it('页面上：不抛未处理的异常，照常显示其余几块并说哪一块没取到', async () => {
    await without('listPendingApprovals', async () => {
      await render();
      expect(section('approvals')).toBeNull();
      expect(section('questions')).toBeTruthy();
      expect(mount.querySelector('[data-testid="pending-partial"]')!.textContent).toBe('dashboard.pending.partial dashboard.pending.approvals');
    });
  });
});
