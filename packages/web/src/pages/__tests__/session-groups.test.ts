import { describe, it, expect } from 'vitest';
import {
  AUTO_COLLAPSE_CHOICES, DEFAULT_SESSION_PREFS, SESSION_GROUP_ORDER,
  collectionActivity, groupCollections, groupOf, readSessionPrefs, setCollapsed, togglePinned,
  type SessionPrefs,
} from '../session-groups';

/**
 * 会话列表分组（2026-12-25）：已固定 / 进行中 / 等你处理 / 今天 / 更早 / 已收起。
 * 时钟钉在 2026-12-25 10:00（本地时间），不依赖真实日期。
 */

const NOW = new Date('2026-12-25T10:00:00.000');
const col = (root: string, status: string, lastAt: string) => ({ root, sessionIds: [root], status, lastAt });
const names = (prefs: SessionPrefs, cols: ReturnType<typeof col>[]) => groupCollections(cols, prefs, NOW).map(g => [g.name, g.items.map(c => c.root)]);

describe('groupOf · 一条会话进哪一组', () => {
  const prefs = DEFAULT_SESSION_PREFS;

  it('固定的最优先：哪怕早就不动了、状态是完成，也在"已固定"里', () => {
    expect(groupOf(col('sess_p', 'completed', '2026-01-01T00:00:00.000Z'), { ...prefs, pinned: ['sess_p'] }, NOW)).toBe('pinned');
  });

  it('进行中（已创建 / 运行中）→ 进行中；等你处理（等审批 / 等回答）→ 等你处理', () => {
    expect(groupOf(col('a', 'created', '2026-12-01T00:00:00.000Z'), prefs, NOW)).toBe('running');
    expect(groupOf(col('b', 'running', '2026-12-01T00:00:00.000Z'), prefs, NOW)).toBe('running');
    expect(groupOf(col('c', 'waiting_human', '2026-12-01T00:00:00.000Z'), prefs, NOW)).toBe('waiting');
  });

  it('今天有消息 → 今天；更早的 → 更早', () => {
    expect(groupOf(col('a', 'completed', '2026-12-25T00:30:00.000'), prefs, NOW)).toBe('today');
    expect(groupOf(col('b', 'completed', '2026-12-24T23:59:00.000'), prefs, NOW)).toBe('earlier');
  });

  it('N 天不动 → 自动收起（默认 7 天；刚好满 7 天也算）；关掉（0）就不收', () => {
    const tenDaysAgo = new Date(NOW.getTime() - 10 * 24 * 3600 * 1000).toISOString();
    expect(groupOf(col('old', 'completed', tenDaysAgo), prefs, NOW)).toBe('collapsed');
    const exactlySeven = new Date(NOW.getTime() - 7 * 24 * 3600 * 1000).toISOString();
    expect(groupOf(col('seven', 'completed', exactlySeven), prefs, NOW)).toBe('collapsed');
    expect(groupOf(col('old', 'completed', tenDaysAgo), { ...prefs, autoCollapseDays: 0 }, NOW)).toBe('earlier');
    expect(groupOf(col('old', 'completed', tenDaysAgo), { ...prefs, autoCollapseDays: 30 }, NOW)).toBe('earlier');
  });

  it('进行中 / 等你处理的会话再久也不会被自动收起', () => {
    const longAgo = '2026-01-01T00:00:00.000Z';
    expect(groupOf(col('r', 'running', longAgo), prefs, NOW)).toBe('running');
    expect(groupOf(col('w', 'waiting_human', longAgo), prefs, NOW)).toBe('waiting');
  });

  it('手动收起：收起之后没有新消息 → 已收起；之后又来了新消息 → 自动醒来', () => {
    const prefs2: SessionPrefs = { ...prefs, collapsedAt: { sess_m: '2026-12-24T12:00:00.000Z' } };
    expect(groupOf(col('sess_m', 'completed', '2026-12-24T09:00:00.000Z'), prefs2, NOW)).toBe('collapsed');
    expect(groupOf(col('sess_m', 'completed', '2026-12-25T08:00:00.000Z'), prefs2, NOW)).toBe('today');
  });

  it('手动收起能压过"今天"，但压不过固定 / 进行中 / 等你处理', () => {
    const prefs2: SessionPrefs = { ...prefs, collapsedAt: { sess_m: '2026-12-25T09:30:00.000Z' } };
    const recent = col('sess_m', 'completed', '2026-12-25T09:00:00.000Z');
    expect(groupOf(recent, prefs2, NOW)).toBe('collapsed');
    expect(groupOf(recent, { ...prefs2, pinned: ['sess_m'] }, NOW)).toBe('pinned');
    expect(groupOf({ ...recent, status: 'running' }, prefs2, NOW)).toBe('running');
  });
});

describe('groupCollections · 组的顺序与空组', () => {
  it('固定 → 进行中 → 等你处理 → 今天 → 更早 → 已收起；空组不出现；组内保持传入的顺序', () => {
    const got = names(DEFAULT_SESSION_PREFS, [
      col('e1', 'completed', '2026-12-20T00:00:00.000Z'),
      col('t1', 'completed', '2026-12-25T08:00:00.000Z'),
      col('r1', 'running', '2026-12-01T00:00:00.000Z'),
      col('c1', 'completed', '2026-12-01T00:00:00.000Z'),
      col('e2', 'failed', '2026-12-23T00:00:00.000Z'),
      col('w1', 'waiting_human', '2026-12-10T00:00:00.000Z'),
    ]);
    expect(got).toEqual([
      ['running', ['r1']],
      ['waiting', ['w1']],
      ['today', ['t1']],
      ['earlier', ['e1', 'e2']],
      ['collapsed', ['c1']],
    ]);
    expect(names({ ...DEFAULT_SESSION_PREFS, pinned: ['p1'] }, [col('p1', 'completed', '2026-01-01T00:00:00.000Z')])).toEqual([['pinned', ['p1']]]);
    expect(SESSION_GROUP_ORDER).toEqual(['pinned', 'running', 'waiting', 'today', 'earlier', 'collapsed']);
    expect(groupCollections([], DEFAULT_SESSION_PREFS, NOW)).toEqual([]);
  });
});

describe('collectionActivity · 从对话集的各轮里算"最近活动"和"最要紧的状态"', () => {
  it('最近活动取所有轮里最新的创建时间；状态按 进行中 > 等你处理 > 其它', () => {
    const act = collectionActivity({
      root: 'root',
      sessions: [
        { sessionId: 'root', runs: [{ status: 'completed', createdAt: '2026-12-20T00:00:00.000Z' }, { status: 'completed', createdAt: '2026-12-19T00:00:00.000Z' }] },
        { sessionId: 'branch', runs: [{ status: 'waiting_human', createdAt: '2026-12-24T00:00:00.000Z' }] },
      ],
    });
    expect(act).toEqual({ root: 'root', sessionIds: ['root', 'branch'], lastAt: '2026-12-24T00:00:00.000Z', status: 'waiting_human' });
    expect(collectionActivity({ root: 'r', sessions: [{ sessionId: 'r', runs: [{ status: 'waiting_human', createdAt: '2026-12-24T00:00:00.000Z' }] }, { sessionId: 'b', runs: [{ status: 'running', createdAt: '2026-12-01T00:00:00.000Z' }] }] }).status).toBe('running');
    expect(collectionActivity({ root: 'r', sessions: [{ sessionId: null, runs: [] }] }).sessionIds).toEqual([]);
  });
});

describe('偏好：读、固定、收起', () => {
  it('读偏好：没有 / 坏了 → 默认（7 天自动收起）；字段不成形 → 该项回默认，其余保留', () => {
    expect(readSessionPrefs(null)).toEqual(DEFAULT_SESSION_PREFS);
    expect(readSessionPrefs('{ 坏掉的')).toEqual(DEFAULT_SESSION_PREFS);
    expect(readSessionPrefs(JSON.stringify({ pinned: ['a', 3, null], collapsedAt: ['x'], autoCollapseDays: 99 }))).toEqual({ pinned: ['a'], collapsedAt: {}, autoCollapseDays: 7 });
    expect(readSessionPrefs(JSON.stringify({ pinned: [], collapsedAt: { s1: '2026-12-25T00:00:00.000Z', s2: 5 }, autoCollapseDays: 30 }))).toEqual({ pinned: [], collapsedAt: { s1: '2026-12-25T00:00:00.000Z' }, autoCollapseDays: 30 });
    expect(AUTO_COLLAPSE_CHOICES).toEqual([0, 3, 7, 30]);
  });

  it('固定：没钉过的钉上；这条对话集的会话都钉着 → 全部取消；不动入参', () => {
    const base: SessionPrefs = { pinned: ['x'], collapsedAt: {}, autoCollapseDays: 7 };
    const pinned = togglePinned(base, ['root', 'branch']);
    expect(pinned.pinned).toEqual(['x', 'root', 'branch']);
    expect(base.pinned).toEqual(['x']);
    expect(togglePinned(pinned, ['root', 'branch']).pinned).toEqual(['x']); // 全钉着 → 全部取消
    expect(togglePinned(pinned, ['root']).pinned).toEqual(['x', 'branch']); // 给的那部分全钉着 → 取消这部分
    expect(togglePinned({ ...base, pinned: ['x', 'root'] }, ['root', 'branch']).pinned).toEqual(['x', 'root', 'branch']); // 只钉了一部分 → 补齐
    expect(togglePinned(base, []).pinned).toEqual(['x']);
  });

  it('收起记下时刻；展开删掉记录；别的会话的记录不受影响', () => {
    const prefs = setCollapsed(DEFAULT_SESSION_PREFS, 's1', true, NOW);
    expect(prefs.collapsedAt).toEqual({ s1: NOW.toISOString() });
    const both = setCollapsed(prefs, 's2', true, NOW);
    expect(setCollapsed(both, 's1', false).collapsedAt).toEqual({ s2: NOW.toISOString() });
    expect(DEFAULT_SESSION_PREFS.collapsedAt).toEqual({});
  });
});
