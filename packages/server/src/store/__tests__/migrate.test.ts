import { describe, it, expect, afterAll, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import Database from 'better-sqlite3';
import { createDb } from '../db.js';
import { migrate } from '../migrate.js';
import { MIGRATIONS } from '../migrations/index.js';

const tmp = mkdtempSync(join(tmpdir(), 'coral-migrate-test-'));
const dbPath = join(tmp, 'test.db');

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

/** 造一个"比程序新"的数据库：全部迁移照常应用，再记一条程序不认识的版本 */
function withFutureVersion(db: Database.Database, version = 999): void {
  migrate(db, MIGRATIONS);
  db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
    .run(version, 'from-a-newer-program', new Date().toISOString());
}
const appliedVersions = (db: Database.Database) =>
  (db.prepare('SELECT version FROM schema_migrations ORDER BY version').all() as any[]).map(r => r.version);

afterEach(() => {
  delete process.env.CORAL_ALLOW_NEWER_DB;
  vi.restoreAllMocks();
});

describe('旧程序遇到新数据库', () => {
  const latest = MIGRATIONS[MIGRATIONS.length - 1].version;

  it('数据库已应用的版本比程序认识的新 → 拒绝（抛错）；错误里写明两边各是哪个版本、怎么办', () => {
    const db = new Database(':memory:');
    withFutureVersion(db);
    const before = appliedVersions(db);
    // 前提：库里确实有一条比程序新的版本，不然这条用例红和绿都不算数
    expect(Math.max(...before)).toBeGreaterThan(latest);

    let message = '';
    try { migrate(db, MIGRATIONS); } catch (err) { message = String((err as Error).message); }
    expect(message).not.toBe('');
    expect(message).toContain('v999');
    expect(message).toContain(`v${latest}`);
    expect(message).toContain('CORAL_ALLOW_NEWER_DB');
    // 拒绝就是不碰：一条迁移都没应用、原有记录没动
    expect(appliedVersions(db)).toEqual(before);
    db.close();
  });

  it('设置了 CORAL_ALLOW_NEWER_DB=1 → 放行并告警；自己认识的、还没应用的迁移照常应用', () => {
    process.env.CORAL_ALLOW_NEWER_DB = '1';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const db = new Database(':memory:');
    // 旧程序只认识到倒数第三个版本；库里除了它的全部版本，还多一条来自更新程序的记录
    const older = MIGRATIONS.slice(0, -2);
    migrate(db, older);
    const future = MIGRATIONS.length + 100;
    db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
      .run(future, 'from-a-newer-program', new Date().toISOString());

    // 前提：这个库对这个程序来说确实"更新"
    expect(future).toBeGreaterThan(MIGRATIONS[MIGRATIONS.length - 1].version);
    const appliedNow = migrate(db, MIGRATIONS);            // 认识得更全的程序（仍然不认识 future）
    expect(appliedNow).toBe(2);                             // 补上了缺的两个
    expect(appliedVersions(db)).toEqual([...older.map(m => m.version), ...MIGRATIONS.slice(-2).map(m => m.version), future].sort((a, b) => a - b));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain(`v${future}`);
    db.close();
  });

  it('走正式开库入口也一样：createDb 遇到更新的库会拒绝，而不是带着不认识的结构继续跑', () => {
    const file = join(tmp, 'newer.db');
    const first = createDb(file);
    withFutureVersion(first);
    first.close();
    expect(existsSync(file)).toBe(true);
    expect(() => createDb(file)).toThrow(/v999/);
  });

  it('库比程序旧或一样老（正常的升级路径）→ 不受影响', () => {
    const db = new Database(':memory:');
    expect(migrate(db, MIGRATIONS)).toBe(MIGRATIONS.length);
    expect(migrate(db, MIGRATIONS)).toBe(0);
    const newer = [...MIGRATIONS, { version: latest + 1, name: 'next', statements: ['CREATE TABLE next_table (a)'] }];
    expect(migrate(db, newer)).toBe(1);
    expect(appliedVersions(db)).toHaveLength(MIGRATIONS.length + 1);
    db.close();
  });
  it('009：模型配置有单价列、任务有"是否已计价"列；从 008 升级上来的老库，已有的任务标成"未计价"', () => {
    const db = createDb(join(tmp, 'priced.db'));
    const profileCols = (db.prepare(`PRAGMA table_info(llm_profiles)`).all() as any[]).map(c => c.name);
    const runCols = (db.prepare(`PRAGMA table_info(runs)`).all() as any[]).map(c => c.name);
    expect(profileCols).toContain('price_json');
    expect(runCols).toContain('cost_priced');
    expect((db.prepare(`SELECT cost_priced FROM runs LIMIT 1`).all() as any[])).toEqual([]);   // 全新库：还没有任务

    // 升级路径：先用只到 008 的迁移建库并写入一个任务，再用全部迁移打开
    const old = new Database(':memory:');
    migrate(old, MIGRATIONS.slice(0, 8));
    old.prepare(`INSERT INTO runs (id, goal, mode, status, cost_usd, tokens_in, tokens_out, created_at, updated_at) VALUES ('r_old', 'g', 'free', 'completed', 0, 10, 5, 't', 't')`).run();
    expect(migrate(old, MIGRATIONS)).toBe(1);                                              // 正好补上 009
    expect(old.prepare(`SELECT cost_priced FROM runs WHERE id = 'r_old'`).get()).toEqual({ cost_priced: 0 });
    db.close();
    old.close();
  });
});

describe('migration runner', () => {
  it('全新库：应用全部迁移并记录版本', () => {
    const db = createDb(dbPath);
    const rows = db.prepare('SELECT version, name FROM schema_migrations ORDER BY version').all() as any[];
    expect(rows.map(r => r.version)).toEqual(MIGRATIONS.map(m => m.version));
    expect(existsSync(dbPath)).toBe(true);
    db.close();
  });

  it('重开同一个库：幂等，不重复应用', () => {
    const db = createDb(dbPath);
    const rows = db.prepare('SELECT COUNT(*) AS n FROM schema_migrations').get() as any;
    expect(rows.n).toBe(MIGRATIONS.length);
    db.close();
  });

  it('001 包含 v2 内核表与过渡期 v1 表', () => {
    const db = createDb(join(tmp, 'fresh.db'));
    const tables = (db.prepare(
      `SELECT name FROM sqlite_master WHERE type='table' ORDER BY name`
    ).all() as any[]).map(r => r.name);
    for (const t of [
      'runs', 'events', 'checkpoints', 'llm_profiles', 'mcp_servers', 'skill_stats', 'kv',
      'tasks', 'plans', 'agents', 'audit_events', 'schema_migrations',
    ]) {
      expect(tables).toContain(t);
    }
    db.close();
  });

  it('迁移失败整体回滚（事务性）', () => {
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    migrate(db, MIGRATIONS);
    const before = (db.prepare('SELECT COUNT(*) AS n FROM schema_migrations').get() as any).n;
    const bad = [{ version: 99, name: 'bad', statements: ['CREATE TABLE ok_table (a)', 'THIS IS NOT SQL'] }];
    expect(() => migrate(db, bad)).toThrow();
    const after = (db.prepare('SELECT COUNT(*) AS n FROM schema_migrations').get() as any).n;
    expect(after).toBe(before);
    // 坏迁移里的第一条语句也必须被回滚
    const hasOkTable = db.prepare(`SELECT name FROM sqlite_master WHERE name='ok_table'`).get();
    expect(hasOkTable).toBeUndefined();
    db.close();
  });
});
