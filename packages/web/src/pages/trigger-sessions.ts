/**
 * 触发器的落点（2026-12-25）：心跳触发可以续接到某条已有会话——到点不开新对话，把任务作为新消息投递进去。
 * 这里是从任务列表里挑出"可以续写的会话"的纯逻辑，给连接器页的触发器表单用。
 */

export interface SessionOption {
  sessionId: string;
  /** 这条会话最新一轮的目标（列表里第一条） */
  title: string;
  lastAt: string;
  runs: number;
}

/**
 * 按会话归并任务列表 → 可续写的会话，最近的在前。
 * 不收：不属于任何会话的任务、图模式任务、评测会话（评测记录只服务评测本身，不该被续写）。
 */
export function sessionOptions(
  items: Array<{ session_id?: string | null; goal?: string | null; created_at?: string; mode?: string; automation_session?: boolean; [extra: string]: unknown }>,
): SessionOption[] {
  const bySession = new Map<string, SessionOption>();
  for (const it of items) {
    const sid = it.session_id;
    if (!sid || it.mode === 'graph' || it.automation_session) continue;
    const cur = bySession.get(sid);
    if (!cur) {
      bySession.set(sid, { sessionId: sid, title: (it.goal ?? '').trim().slice(0, 40), lastAt: it.created_at ?? '', runs: 1 });
      continue;
    }
    cur.runs++;
    if ((it.created_at ?? '') > cur.lastAt) cur.lastAt = it.created_at ?? '';
  }
  return [...bySession.values()].sort((a, b) => b.lastAt.localeCompare(a.lastAt));
}

/**
 * "自己起一条对话线"用的会话 ID：这个触发器之后每一轮都落在这一条线里（和手动开的对话分开）。
 * 形状满足服务端的校验（4–64 位字母 / 数字 / - / _）。
 */
export function newOwnLineId(): string {
  return `sess_trig_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}
