import Database from 'better-sqlite3';
import { mkdirSync } from 'fs';
import { dirname } from 'path';
import { platformConfig, assertDataDirIsIntended } from '../services/config.js';
import { migrate } from './migrate.js';

export type DB = Database.Database;

/**
 * 打开（或创建）SQLite 数据库并应用全部迁移。
 * WAL 模式：写入即持久（修复 v1 JsonStore 全量重写 + 崩溃丢数据的 A7 缺陷）。
 * 直接给路径的调用（测试、工具）不受数据目录校验管——路径就是你指定的。
 */
export function createDb(filePath: string): DB {
  mkdirSync(dirname(filePath), { recursive: true });
  const db = new Database(filePath);
  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  try {
    migrate(db);
  } catch (err) {
    // 迁移没过（库比程序新、迁移语句失败）：把手里的连接关掉再往上抛，不给调用方留一个半开的库
    db.close();
    throw err;
  }
  return db;
}

let instance: DB | null = null;

/**
 * 进程级单例 — 数据库路径来自 platformConfig.databasePath（默认 data/coral.db）。
 * 开库之前先过数据目录校验（2026-12-25）：每个入口最后都从这里开库，所以守在这里——
 * 不在"从当前目录推出来的地方"悄悄新建数据库；显式允许用 CORAL_ALLOW_NEW_CWD_DATA=1。
 */
export function getDb(): DB {
  if (!instance) {
    assertDataDirIsIntended();
    instance = createDb(platformConfig.databasePath);
  }
  return instance;
}

/** 优雅关闭：应在 app.close() 之后调用（避免关闭期间新事件写入失败） */
export function closeDb(): void {
  if (instance) {
    try { instance.close(); } catch { /* 已关闭 */ }
    instance = null;
  }
}
