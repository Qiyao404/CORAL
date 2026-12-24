import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import Database from 'better-sqlite3';
import { checkDatabase, databaseVersionCheck } from '../doctor.js';
import { migrate } from '../../store/migrate.js';
import { MIGRATIONS } from '../../store/migrations/index.js';

/**
 * `coral doctor` 的数据库版本检查（2026-12-23）：启动会被迁移守卫拒绝的那种库（旧程序开新库），
 * 在自检里也要看得出来，并给出路——不然用户只看到"服务起不来"。
 */

describe('doctor：数据库版本检查', () => {
  const latest = MIGRATIONS[MIGRATIONS.length - 1].version;

  it('库里的版本比程序新 → fail，写明两边各是哪个版本、怎么办；一样老或更旧 → 不报', () => {
    // 前提：latest 确实是程序认识的最大版本
    expect(Math.max(...MIGRATIONS.map(m => m.version))).toBe(latest);
    const check = databaseVersionCheck(latest + 1, latest);
    expect(check?.status).toBe('fail');
    expect(check?.summary).toContain(`v${latest + 1}`);
    expect(check?.summary).toContain(`v${latest}`);
    expect(check?.fix).toContain('CORAL_ALLOW_NEWER_DB');
    expect(databaseVersionCheck(latest, latest)).toBeNull();
    expect(databaseVersionCheck(latest - 1, latest)).toBeNull();
    expect(databaseVersionCheck(null, latest)).toBeNull();   // 迁移记录表还是空的
  });

  it('对真实库文件：正常的库是 ok；记入一条更新的版本之后是 fail（只读打开，不改库）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'coral-doctor-db-'));
    const file = join(dir, 'coral.db');
    try {
      const db = new Database(file);
      try {
        migrate(db);
        expect(checkDatabase(file).status).toBe('ok');
        db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)')
          .run(999, 'from-a-newer-program', new Date().toISOString());
      } finally {
        db.close();   // 不关的话 Windows 上文件被占着，下面删不掉
      }

      const after = checkDatabase(file);
      expect(after.status).toBe('fail');
      expect(after.summary).toContain('v999');
      expect(after.fix).toContain('CORAL_ALLOW_NEWER_DB');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
