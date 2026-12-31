import { getDb } from './db.js';
import { AUTOMATION_PREFIXES } from './run-store.js';

// 控制台和任务中心共用同一范围。只取列表字段，正文、轨迹及工作流定义留给详情页。
const tasks = `
  SELECT id AS taskId, json_extract(json, '$.goal') AS goal,
    json_extract(json, '$.status') AS status, created_at AS createdAt,
    NULL AS mode, NULL AS sessionId, rowid AS position, NULL AS endReason
  FROM tasks
  UNION ALL
  SELECT id, goal,
    CASE WHEN status = 'running' THEN 'executing'
         WHEN status = 'cancelled' AND mode = 'free' AND coalesce(end_reason,'') <> 'time_limit' THEN 'paused'
         ELSE status END,
    created_at, mode, session_id, rowid, end_reason
  FROM runs
  WHERE (mode = 'graph' OR session_id <> '')
    AND ${AUTOMATION_PREFIXES.map(() => "coalesce(session_id, '') NOT GLOB ?").join(' AND ')}`;
const patterns = AUTOMATION_PREFIXES.map(prefix => prefix + '*');

export function taskOverview(status: string | undefined, limit: number, offset: number, query = '', follow = false) {
  const filters = [];
  const params = [...patterns];
  // 只展示仍可处理的末轮。改写会开启新会话，原来的暂停轮次也要从跟进移走。
  if (follow) filters.push(`mode IS NOT NULL AND (status IN ('created','executing','waiting_human') OR (
    mode = 'free' AND (status IN ('paused','failed') OR endReason IN ('budget_exceeded','network_down','delivery_missing','verification_failed'))
    AND NOT EXISTS (SELECT 1 FROM runs n WHERE n.session_id = t.sessionId AND n.rowid > t.position)
    AND NOT EXISTS (SELECT 1 FROM runs n WHERE n.parent_run_id = t.taskId AND n.fork_from_seq IS NULL)
  ))`);
  if (status) { filters.push('status = ?'); params.push(status); }
  if (query) { filters.push('instr(lower(goal), lower(?)) > 0'); params.push(query); }
  const where = filters.length ? 'WHERE ' + filters.join(' AND ') : '';
  const db = getDb();
  const { total } = db.prepare(`SELECT COUNT(*) AS total FROM (${tasks}) t ${where}`).get(...params) as { total: number };
  // 只取最近一次主任务计划中的在办事项，不回退到过期步骤，也不传整份计划。
  const progress = follow ? `, endReason, CASE WHEN status='executing' THEN (
    SELECT json_extract(todo.value, '$.content') FROM json_each((
      SELECT payload_json FROM events WHERE run_id=t.taskId AND type='todo.updated'
        AND coalesce(agent_id, 'main')='main' ORDER BY seq DESC LIMIT 1
    ), '$.todos') todo WHERE json_extract(todo.value, '$.status')='in_progress' LIMIT 1
  ) END AS currentStep` : '';
  const items = db.prepare(`SELECT taskId, goal, status, createdAt, mode, sessionId${progress} FROM (${tasks}) t ${where}
    ORDER BY createdAt DESC, position DESC, taskId DESC LIMIT ? OFFSET ?`).all(...params, limit, offset);
  return { total, items };
}

export function taskCounts(): Record<string, number> {
  const rows = getDb().prepare(`SELECT status, COUNT(*) AS n FROM (${tasks}) GROUP BY status`)
    .all(...patterns) as { status: string; n: number }[];
  return Object.fromEntries(rows.map(r => [r.status, r.n]));
}
