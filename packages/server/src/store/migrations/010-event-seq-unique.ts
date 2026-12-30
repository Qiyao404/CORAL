import type { Migration } from '../migrate.js';

/**
 * 010 — 事件序号唯一（E3）
 *
 * 背景：events 表从建库起只有主键 id 和一个普通索引，同一个任务里两条事件用同一个 seq 没有任何东西拦。
 * 真实库里量到（2026-12-30，443 个任务）：4 个任务的事件序号重复——同一任务的事件曾由两个发号器各数各的，
 * 重启时的"启动收尸"还会给已经结束的任务再写一条。seq 是回放与断线续传的游标（afterSeq），重了会漏读、乱序。
 * 方案：
 *  · 先给撞号的任务按写入顺序重排成连续序列（只动有重复的任务；没撞号的任务—even 序号有空隙—一个数都不动）；
 *  · 重建 events 表，加 UNIQUE (run_id, seq)。SQLite 不能给已有的表补唯一约束，只能重建；
 *    原来的普通索引 idx_events_run 与唯一索引用的是同一组列，不再单独建。
 * 检查点的 seq 是独立的一套（步号 / 节点号），与事件 seq 无关，重排不影响它。
 */
export default {
  version: 10,
  name: 'event-seq-unique',
  statements: [
    `UPDATE events SET seq = (
       SELECT COUNT(*) FROM events AS e2 WHERE e2.run_id = events.run_id AND e2.rowid <= events.rowid
     )
     WHERE run_id IN (SELECT run_id FROM events GROUP BY run_id, seq HAVING COUNT(*) > 1)`,
    `CREATE TABLE events_rebuilt (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      seq INTEGER NOT NULL,
      type TEXT NOT NULL,
      agent_id TEXT,
      tool_name TEXT,
      payload_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      UNIQUE (run_id, seq)
    )`,
    `INSERT INTO events_rebuilt (id, run_id, seq, type, agent_id, tool_name, payload_json, created_at)
     SELECT id, run_id, seq, type, agent_id, tool_name, payload_json, created_at FROM events ORDER BY rowid`,
    `DROP TABLE events`,
    `ALTER TABLE events_rebuilt RENAME TO events`,
  ],
} satisfies Migration;
