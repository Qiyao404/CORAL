import type { DB } from './db.js';
import { MIGRATIONS } from './migrations/index.js';

/** 一个迁移 = 一个版本号 + 一组按序执行的静态 SQL 语句 */
export interface Migration {
  version: number;
  name: string;
  statements: string[];
}

/**
 * 极简迁移框架（M0-1）：
 *  · schema_migrations 表记录已应用版本
 *  · 每个迁移在单个事务内执行全部语句并记录版本号，失败整体回滚
 *  · 幂等：重复调用只应用未执行的迁移
 *  · 拒绝"旧程序开新库"（2026-12-23）：库里有本程序不认识的版本 → 抛错，一条迁移都不应用。
 *    为什么：旧程序遇到新表结构，轻则某条查询报错，重则把新字段写成默认值、悄悄丢数据——
 *    报错看得见，丢数据看不见。确实要用旧版本打开（先备份），设置 CORAL_ALLOW_NEWER_DB=1：放行并告警。
 */
export function migrate(db: DB, migrations: Migration[] = MIGRATIONS): number {
  const list = migrations.slice().sort((a, b) => a.version - b.version);

  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    applied_at TEXT NOT NULL
  )`);

  const appliedList = (
    db.prepare('SELECT version FROM schema_migrations').all() as Array<{ version: number }>
  ).map(r => r.version);
  const applied = new Set(appliedList);

  const knownMax = list.length ? list[list.length - 1].version : 0;
  const newest = Math.max(0, ...appliedList);
  if (newest > knownMax) {
    const allow = process.env.CORAL_ALLOW_NEWER_DB === '1';
    const what = `数据库比程序新：数据库已应用到 v${newest}，本程序只认识到 v${knownMax}`;
    if (!allow) {
      throw new Error(`${what}。这是用旧版本的程序打开了新版本的数据。请升级程序后再启动；确实要用旧版本打开，先备份再设置 CORAL_ALLOW_NEWER_DB=1`);
    }
    console.warn(`[数据库迁移] ${what}；CORAL_ALLOW_NEWER_DB=1，按旧版本的结构继续`);
  }

  const apply = db.transaction((m: Migration) => {
    for (const stmt of m.statements) db.exec(stmt);
    db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
      .run(m.version, m.name, new Date().toISOString());
  });

  let appliedNow = 0;
  for (const m of list) {
    if (applied.has(m.version)) continue;
    apply(m);
    appliedNow++;
    console.log(`[数据库迁移] 已应用 v${m.version} ${m.name}`);
  }
  return appliedNow;
}
