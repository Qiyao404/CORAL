import type { Migration } from '../migrate.js';

/**
 * 008 — 触发器三条护栏（2026-12-18）
 *
 * 背景：调度循环扫到到期的就发射，上一轮还没跑完也会再开一轮——间隔 60 秒、任务跑 5 分钟，就会叠 5 个；
 * 也没有"这一跑用了多久、为什么没触发 / 为什么被取消"的逐次记录；也没有单轮的墙钟时限。
 * 方案：
 *  · schedules 补两列：last_run_id（防重叠：上一轮的 run 还活着就跳过这一次）、
 *    max_duration_min（单轮时限，分钟；NULL = 不限）；
 *  · 新表 trigger_executions：逐次执行记录（时间 / 对应的 run / 结果 / 说明），每个触发器只留最近 200 条。
 */
export default {
  version: 8,
  name: 'trigger-guards',
  statements: [
    `ALTER TABLE schedules ADD COLUMN last_run_id TEXT`,
    `ALTER TABLE schedules ADD COLUMN max_duration_min INTEGER`,
    `CREATE TABLE IF NOT EXISTS trigger_executions (
      id TEXT PRIMARY KEY,
      schedule_id TEXT NOT NULL,
      fired_at TEXT NOT NULL,
      run_id TEXT,
      status TEXT NOT NULL CHECK (status IN ('started','skipped','failed','timed_out')),
      detail TEXT,
      duration_ms INTEGER
    )`,
    `CREATE INDEX IF NOT EXISTS idx_trigger_executions_schedule ON trigger_executions(schedule_id, fired_at)`,
  ],
} as Migration;
