import { getDb } from './db.js';
import { AUTOMATION_PREFIXES } from './run-store.js';

// 控制台和任务中心共用同一范围。只取列表字段，正文、轨迹及工作流定义留给详情页。
const tasks = `
  SELECT id AS taskId, json_extract(json, '$.goal') AS goal,
    json_extract(json, '$.status') AS status, created_at AS createdAt,
    NULL AS mode, NULL AS sessionId, rowid AS position
  FROM tasks
  UNION ALL
  SELECT id, goal,
    CASE WHEN status = 'running' THEN 'executing'
         WHEN status = 'cancelled' AND mode = 'free' AND coalesce(end_reason,'') <> 'time_limit' THEN 'paused'
         ELSE status END,
    created_at, mode, session_id, rowid
  FROM runs
  WHERE (mode = 'graph' OR session_id <> '')
    AND ${AUTOMATION_PREFIXES.map(() => "coalesce(session_id, '') NOT GLOB ?").join(' AND ')}`;
const patterns = AUTOMATION_PREFIXES.map(prefix => prefix + '*');

export function taskOverview(status: string | undefined, limit: number, offset: number, query = '') {
  const filters = [];
  const params = [...patterns];
  if (status) { filters.push('status = ?'); params.push(status); }
  if (query) { filters.push('instr(lower(goal), lower(?)) > 0'); params.push(query); }
  const where = filters.length ? 'WHERE ' + filters.join(' AND ') : '';
  const db = getDb();
  const { total } = db.prepare(`SELECT COUNT(*) AS total FROM (${tasks}) ${where}`).get(...params) as { total: number };
  const items = db.prepare(`SELECT taskId, goal, status, createdAt, mode, sessionId FROM (${tasks}) ${where}
    ORDER BY createdAt DESC, position DESC, taskId DESC LIMIT ? OFFSET ?`).all(...params, limit, offset);
  return { total, items };
}

export function taskCounts(): Record<string, number> {
  const rows = getDb().prepare(`SELECT status, COUNT(*) AS n FROM (${tasks}) GROUP BY status`)
    .all(...patterns) as { status: string; n: number }[];
  return Object.fromEntries(rows.map(r => [r.status, r.n]));
}
