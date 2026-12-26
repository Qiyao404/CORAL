/**
 * 会话列表的分组与固定（2026-12-25）：列表只按会话排，时间一长就被旧会话淹没。
 * 分组：已固定 / 进行中 / 等你处理 / 今天 / 更早 / 已收起。
 *  · 固定：用户钉住的会话永远在最上面，不会被自动收起
 *  · 收起有两种来路——用户手动收起（记下收起的时刻）、N 天不动自动收起（天数可设，可关）
 *  · 醒来：收起之后这条会话又有新消息（比收起时刻新）→ 自动回到列表里
 * 偏好存在浏览器本地（coral.sessions.prefs）。
 */

export type SessionGroupName = 'pinned' | 'running' | 'waiting' | 'today' | 'earlier' | 'collapsed';
export const SESSION_GROUP_ORDER: SessionGroupName[] = ['pinned', 'running', 'waiting', 'today', 'earlier', 'collapsed'];

export interface SessionPrefs {
  /** 固定到列表顶部的会话（按会话 ID） */
  pinned: string[];
  /** 用户手动收起的会话：对话集的根会话 ID → 收下的时刻（ISO） */
  collapsedAt: Record<string, string>;
  /** 多少天不动自动收起；0 = 关 */
  autoCollapseDays: number;
}
export const DEFAULT_SESSION_PREFS: SessionPrefs = { pinned: [], collapsedAt: {}, autoCollapseDays: 7 };
export const AUTO_COLLAPSE_CHOICES = [0, 3, 7, 30];
const PREFS_KEY = 'coral.sessions.prefs';
const DAY_MS = 24 * 60 * 60 * 1000;
const ACTIVE_STATUSES = new Set(['created', 'running']);
const WAITING_STATUS = 'waiting_human';

/** 从本地存储的原文读偏好；没有 / 坏了 / 字段不成形 → 回默认，坏字段当空 */
export function readSessionPrefs(raw: string | null): SessionPrefs {
  if (!raw) return { ...DEFAULT_SESSION_PREFS };
  try {
    const p = JSON.parse(raw);
    const collapsed = p?.collapsedAt;
    return {
      pinned: Array.isArray(p?.pinned) ? p.pinned.filter((x: unknown) => typeof x === 'string') : [],
      collapsedAt: collapsed && typeof collapsed === 'object' && !Array.isArray(collapsed)
        ? Object.fromEntries(Object.entries(collapsed).filter(([, v]) => typeof v === 'string')) as Record<string, string>
        : {},
      autoCollapseDays: AUTO_COLLAPSE_CHOICES.includes(p?.autoCollapseDays) ? p.autoCollapseDays : DEFAULT_SESSION_PREFS.autoCollapseDays,
    };
  } catch {
    return { ...DEFAULT_SESSION_PREFS };
  }
}
export const readStoredSessionPrefs = (): SessionPrefs => readSessionPrefs(localStorage.getItem(PREFS_KEY));
export function writeSessionPrefs(prefs: SessionPrefs): void {
  localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
}

/** 一个对话集（一条会话，或原对话 + 它的分支）在分组时要看的事实 */
export interface GroupableCollection {
  root: string;
  sessionIds: string[];
  /** 最近一次活动（各轮里最新的创建时间） */
  lastAt: string;
  /** 各条会话最新一轮里最要紧的状态：进行中 > 等你处理 > 其它 */
  status: string;
}

export function collectionActivity(col: {
  root: string;
  sessions: Array<{ sessionId: string | null; runs: Array<{ status: string; createdAt: string }> }>;
}): GroupableCollection {
  let lastAt = '';
  let status = '';
  for (const s of col.sessions) {
    for (const r of s.runs) if ((r.createdAt ?? '') > lastAt) lastAt = r.createdAt;
    const latest = s.runs[0]?.status ?? '';
    if (ACTIVE_STATUSES.has(latest)) status = latest;
    else if (latest === WAITING_STATUS && !ACTIVE_STATUSES.has(status)) status = latest;
    else if (!status) status = latest;
  }
  return { root: col.root, sessionIds: col.sessions.map(s => s.sessionId ?? '').filter(Boolean), lastAt, status };
}

const sameLocalDay = (a: Date, b: Date): boolean =>
  a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();

/** 把对话集分到各组（空的组不出；组内保持传入的顺序） */
export function groupCollections<T extends GroupableCollection>(
  cols: T[], prefs: SessionPrefs, now = new Date(),
): Array<{ name: SessionGroupName; items: T[] }> {
  const buckets = new Map<SessionGroupName, T[]>(SESSION_GROUP_ORDER.map(name => [name, []]));
  for (const col of cols) {
    buckets.get(groupOf(col, prefs, now))!.push(col);
  }
  return SESSION_GROUP_ORDER.map(name => ({ name, items: buckets.get(name)! })).filter(g => g.items.length > 0);
}

export function groupOf(col: GroupableCollection, prefs: SessionPrefs, now = new Date()): SessionGroupName {
  if (col.sessionIds.some(id => prefs.pinned.includes(id))) return 'pinned';
  if (ACTIVE_STATUSES.has(col.status)) return 'running';
  if (col.status === WAITING_STATUS) return 'waiting';
  const last = new Date(col.lastAt || 0);
  // 手动收起的：收起之后没有新消息才留在"已收起"里
  const collapsedAt = prefs.collapsedAt[col.root];
  if (collapsedAt && collapsedAt >= col.lastAt) return 'collapsed';
  if (prefs.autoCollapseDays > 0 && col.lastAt && now.getTime() - last.getTime() >= prefs.autoCollapseDays * DAY_MS) return 'collapsed';
  return col.lastAt && sameLocalDay(last, now) ? 'today' : 'earlier';
}

/** 切换一条对话集里所有会话的固定状态；返回新偏好（不改入参） */
export function togglePinned(prefs: SessionPrefs, sessionIds: string[]): SessionPrefs {
  const allPinned = sessionIds.length > 0 && sessionIds.every(id => prefs.pinned.includes(id));
  const next = allPinned
    ? prefs.pinned.filter(id => !sessionIds.includes(id))
    : [...new Set([...prefs.pinned, ...sessionIds])];
  return { ...prefs, pinned: next };
}

/** 手动收起 / 展开一条对话集（按根会话 ID） */
export function setCollapsed(prefs: SessionPrefs, root: string, collapsed: boolean, now = new Date()): SessionPrefs {
  const collapsedAt = { ...prefs.collapsedAt };
  if (collapsed) collapsedAt[root] = now.toISOString();
  else delete collapsedAt[root];
  return { ...prefs, collapsedAt };
}
