import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';

/**
 * 技能导入接口的 allowSecrets（2026-12-25）：确认是误报时，请求体里写 allowSecrets: true 才交给导入器；
 * 不写、或写别的值 → 一律 false（技能包里有疑似密钥的文件就拒收）。导入器自己的行为见
 * skill-runtime/__tests__/skill-importer-secrets.test.ts。
 */

const { importSkills, reloadSkill } = vi.hoisted(() => ({ importSkills: vi.fn(), reloadSkill: vi.fn() }));
vi.mock('../../skill-runtime/skill-importer.js', () => ({ importSkills }));

const Fastify = (await import('fastify')).default;
const { registerSkillImportRoutes } = await import('../skill-import.routes.js');
const { closeDb } = await import('../../store/index.js');

let app: ReturnType<typeof Fastify>;
beforeAll(async () => {
  app = Fastify({ logger: false });
  registerSkillImportRoutes(app, { reloadSkill } as never);
  await app.ready();
  importSkills.mockResolvedValue([]);
});
afterAll(async () => {
  await app.close();
  closeDb();
});

const post = (payload: Record<string, unknown>) => app.inject({
  method: 'POST', url: '/api/skills/import', headers: { 'content-type': 'application/json' }, payload: payload as any,
});

describe('技能导入接口：allowSecrets', () => {
  it('不写 → false；true → true；别的值（字符串 "true"、1）→ false', async () => {
    importSkills.mockClear();
    expect((await post({ source: '/tmp/x' })).statusCode).toBe(200);
    expect((await post({ source: '/tmp/x', allowSecrets: true })).statusCode).toBe(200);
    expect((await post({ source: '/tmp/x', allowSecrets: 'true' })).statusCode).toBe(200);
    expect((await post({ source: '/tmp/x', allowSecrets: 1 })).statusCode).toBe(200);
    // 前提：四次请求都到了导入器
    expect(importSkills).toHaveBeenCalledTimes(4);
    expect(importSkills.mock.calls.map(c => c[1].allowSecrets)).toEqual([false, true, false, false]);
  });

  it('原有的 overwrite / allowEffectDrop 照旧透传', async () => {
    importSkills.mockClear();
    await post({ source: '/tmp/x', overwrite: true, allowEffectDrop: true });
    expect(importSkills.mock.calls[0][1]).toMatchObject({ overwrite: true, allowEffectDrop: true, allowSecrets: false });
  });
});
