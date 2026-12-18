import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import Database from 'better-sqlite3';
import { migrate } from '../migrate.js';
import { MIGRATIONS } from '../migrations/index.js';
import { LlmProfileStore } from '../llm-profile-store.js';
import { TEST_CERT_PEM } from '../../providers/__tests__/fixtures/test-cert.js';

/**
 * 迁移 007（模型配置的两个可选字段：证书 / 额外请求体字段）——老库升级不能丢老配置，
 * 升级后新字段可写可读，一条坏数据也不能挡住整个配置列表。
 * 这里不出现任何真实部署的地址、模型名或证书；证书是单测专用的自签证书。
 */

const tmp = mkdtempSync(join(tmpdir(), 'coral-llm-migrate-'));

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe('迁移 007：老库升级', () => {
  it('已应用到 006 的库 → 追加两列；老配置内容不变、新字段为空', () => {
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    migrate(db, MIGRATIONS.filter(m => m.version <= 6));
    // 老版本的写入方式：只有原来那 9 列
    db.prepare(
      `INSERT INTO llm_profiles (id, name, provider, base_url, model, api_key, is_active, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run('old', '老配置', 'openai-compat', 'https://old.test/v1', 'old-model', 'sk-old-test', 1,
      '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');

    migrate(db, MIGRATIONS);

    const cols = (db.prepare('PRAGMA table_info(llm_profiles)').all() as any[]).map(c => c.name);
    expect(cols).toEqual(expect.arrayContaining(['ca_cert', 'extra_json']));
    const applied = db.prepare('SELECT version FROM schema_migrations ORDER BY version').all() as any[];
    expect(applied.map(r => r.version)).toEqual(MIGRATIONS.map(m => m.version));

    const store = new LlmProfileStore(() => db as any);
    const old = store.get('old')!;
    expect(old).toMatchObject({
      profileId: 'old', name: '老配置', baseUrl: 'https://old.test/v1', model: 'old-model',
      apiKey: 'sk-old-test', isActive: true,
    });
    expect(old.caCert).toBeUndefined();
    expect(old.extraBody).toBeUndefined();
    db.close();
  });

  it('升级后：补上两个字段 → 读回一致；之后只改名字 / 只改生效状态 → 不被清掉', () => {
    const db = new Database(join(tmp, 'upgrade.db'));
    migrate(db, MIGRATIONS);
    const store = new LlmProfileStore(() => db as any);
    store.insert({
      profileId: 'a', name: '自建端点', provider: 'openai-compat', baseUrl: 'https://unit.test/v1', model: 'unit-model',
      apiKey: 'sk-unit-test-0001', isActive: false,
      createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
      caCert: TEST_CERT_PEM, extraBody: { reasoning_effort: 'low', reasoning_budget_tokens: 512 },
    });

    store.update('a', { name: '自建端点·改名', updatedAt: '2026-01-02T00:00:00Z' });
    store.update('a', { isActive: true, updatedAt: '2026-01-03T00:00:00Z' });
    const after = store.get('a')!;
    expect(after.name).toBe('自建端点·改名');
    expect(after.isActive).toBe(true);
    expect(after.caCert).toBe(TEST_CERT_PEM);
    expect(after.extraBody).toEqual({ reasoning_effort: 'low', reasoning_budget_tokens: 512 });
    // 落库形态：证书是文本，额外字段是 JSON 文本
    const row = db.prepare('SELECT ca_cert, extra_json FROM llm_profiles WHERE id = ?').get('a') as any;
    expect(row.ca_cert).toBe(TEST_CERT_PEM);
    expect(JSON.parse(row.extra_json)).toEqual({ reasoning_effort: 'low', reasoning_budget_tokens: 512 });
    db.close();
  });

  it('清掉：null / 空对象 → 两列存 NULL，读出来没有这两个字段', () => {
    const db = new Database(join(tmp, 'clear.db'));
    migrate(db, MIGRATIONS);
    const store = new LlmProfileStore(() => db as any);
    store.insert({
      profileId: 'a', name: '自建端点', provider: 'openai-compat', baseUrl: 'https://unit.test/v1', model: 'unit-model',
      apiKey: 'sk-unit-test-0001', isActive: true,
      createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
      caCert: TEST_CERT_PEM, extraBody: { reasoning_effort: 'low' },
    });
    store.update('a', { caCert: null, extraBody: {} });
    const after = store.get('a')!;
    expect(after.caCert).toBeUndefined();
    expect(after.extraBody).toBeUndefined();
    expect(after.name).toBe('自建端点');
    db.close();
  });

  it('额外字段那一列的内容损坏（不是 JSON / 不是对象）→ 当作没有，不让一条坏数据挡住整个列表', () => {
    const db = new Database(join(tmp, 'corrupt.db'));
    migrate(db, MIGRATIONS);
    const store = new LlmProfileStore(() => db as any);
    store.insert({
      profileId: 'a', name: '自建端点', provider: 'openai-compat', baseUrl: 'https://unit.test/v1', model: 'unit-model',
      apiKey: 'sk-unit-test-0001', isActive: true,
      createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z',
      extraBody: { reasoning_effort: 'low' },
    });
    for (const bad of ['{ not json', '[1,2]', '"text"', 'null']) {
      db.prepare('UPDATE llm_profiles SET extra_json = ? WHERE id = ?').run(bad, 'a');
      expect(store.getAll()).toHaveLength(1);
      expect(store.get('a')!.extraBody).toEqual({});
    }
    db.close();
  });
});
