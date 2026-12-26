import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

/**
 * 裁决接口的"采纳理由"（2026-12-25）：POST /api/evolution/proposals/:id/decide 多收一个可留空的 reason，
 * 原样传给服务；不是字符串就 400（别把对象 / 数字当成理由存进去）。没填时传下去的参数里不带 reason——
 * 老调用方看到的形状不变。版本历史接口把这个技能的采纳记录（adoptions）一并返回。
 */

const tmp = mkdtempSync(join(tmpdir(), 'coral-evo-reason-route-'));
process.env.DATABASE_PATH = join(tmp, 'evo-reason.db');
process.env.SKILLS_DIR = join(tmp, 'skills');

const Fastify = (await import('fastify')).default;
const { FilesystemSkillRegistry } = await import('../../skill-runtime/filesystem-registry.js');
const { SkillExecutor } = await import('../../skill-runtime/skill-executor.js');
const { registerSkillRoutes } = await import('../skill.routes.js');
const { registerEvolutionRoutes } = await import('../evolution.routes.js');
const { listAdoptions } = await import('../../services/skill-adoption-store.js');
const { closeDb } = await import('../../store/index.js');

const decided: Array<{ id: string; accept: boolean; opts: unknown }> = [];

let app: ReturnType<typeof Fastify>;
beforeAll(async () => {
  const skillsDir = join(tmp, 'skills');
  // 两个采纳过的技能：历史接口只带出"这个技能"的记录
  mkdirSync(join(tmp, 'evolution'), { recursive: true });
  writeFileSync(join(tmp, 'evolution', 'adoptions.json'), JSON.stringify([
    {
      skillName: 'adopted', kind: 'skill_revision', proposalId: 'evo_x', runId: 'run-x', decidedAt: '2026-12-25T00:00:00.000Z',
      reason: '旧版在没有网络时会卡住', version: '1.1.0', contentHash: 'a'.repeat(64), previousVersion: '1.0.0', backupFile: '2026-12-25T00-00-00-000Z.md',
    },
    {
      skillName: 'other', kind: 'skill_new', proposalId: 'evo_y', runId: 'run-y', decidedAt: '2026-12-24T00:00:00.000Z',
      reason: '别的技能的记录', version: '1.0.0', contentHash: 'b'.repeat(64), previousVersion: null, backupFile: null,
    },
  ]), 'utf-8');
  for (const name of ['adopted', 'other']) {
    mkdirSync(join(skillsDir, name), { recursive: true });
    writeFileSync(join(skillsDir, name, 'SKILL.md'), `---\nname: ${name}\nversion: "1.1.0"\ndescription: 采纳过的技能\nexecution_mode: llm_only\n---\n\n# ${name}\n\n新版正文\n`, 'utf-8');
  }
  mkdirSync(join(skillsDir, 'adopted', '.history'), { recursive: true });
  writeFileSync(join(skillsDir, 'adopted', '.history', '2026-12-25T00-00-00-000Z.md'), '---\nname: adopted\nversion: "1.0.0"\ndescription: 采纳过的技能\nexecution_mode: llm_only\n---\n\n# adopted\n\n旧版正文\n', 'utf-8');
  const registry = new FilesystemSkillRegistry(skillsDir);
  await registry.reloadAll();
  app = Fastify({ logger: false });
  registerSkillRoutes(app, registry, new SkillExecutor(registry), { listAdoptions: name => listAdoptions(tmp, name) });
  registerEvolutionRoutes(app as any, {
    decide: async (id: string, accept: boolean, opts: unknown) => { decided.push({ id, accept, opts }); return { ok: true, message: '替身' }; },
  } as any);
  await app.ready();
});
afterAll(async () => {
  await app.close();
  closeDb();
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
});

describe('裁决接口：采纳理由原样传给服务', () => {
  const post = (payload: unknown) => app.inject({ method: 'POST', url: '/api/evolution/proposals/p-1/decide', headers: { 'content-type': 'application/json' }, payload: payload as any });

  it('reason 是字符串 → 带下去；没填 → 参数里没有 reason 这个键（老调用方的形状不变）', async () => {
    decided.length = 0;
    expect((await post({ accept: true })).statusCode).toBe(200);
    expect((await post({ accept: true, reason: '' })).statusCode).toBe(200);
    expect((await post({ accept: true, reason: '照着改动说明核对过了' })).statusCode).toBe(200);
    expect(decided.map(d => d.opts)).toEqual([
      { allowEffectDrop: false },
      { allowEffectDrop: false },
      { allowEffectDrop: false, reason: '照着改动说明核对过了' },
    ]);
  });

  it('reason 不是字符串 → 400，服务没被调用', async () => {
    decided.length = 0;
    const r = await post({ accept: true, reason: { text: '不是字符串' } });
    expect(r.statusCode).toBe(400);
    expect(r.json()).toEqual({ error: 'reason 需要是字符串' });
    expect(decided).toHaveLength(0);
  });
});

describe('版本历史接口：带上这个技能的采纳记录', () => {
  it('versions 照旧；adoptions 只有自己的那条，带着理由与它对应的那一版', async () => {
    const r = await app.inject({ method: 'GET', url: '/api/skills/adopted/history' });
    expect(r.statusCode).toBe(200);
    const body = r.json();
    expect(body.versions).toHaveLength(1);
    expect(body.versions[0].origin).toBe('evolution');
    expect(body.adoptions).toHaveLength(1);
    expect(body.adoptions[0]).toMatchObject({ skillName: 'adopted', reason: '旧版在没有网络时会卡住', version: '1.1.0', previousVersion: '1.0.0' });
  });

  it('没有采纳记录的技能 → adoptions 是空数组（不是 undefined）', async () => {
    const r = await app.inject({ method: 'GET', url: '/api/skills/other/history' });
    expect(r.statusCode).toBe(200);
    expect(r.json().versions).toEqual([]);
    expect(r.json().adoptions.map((a: any) => a.skillName)).toEqual(['other']);
  });

  it('注册时没给采纳记录的来源 → adoptions 是空数组，历史照常列', async () => {
    const bare = Fastify({ logger: false });
    const registry = new FilesystemSkillRegistry(join(tmp, 'skills'));
    await registry.reloadAll();
    registerSkillRoutes(bare as any, registry, null as any);
    await bare.ready();
    const r = await bare.inject({ method: 'GET', url: '/api/skills/adopted/history' });
    expect(r.statusCode).toBe(200);
    expect(r.json().adoptions).toEqual([]);
    expect(r.json().versions).toHaveLength(1);
    await bare.close();
  });
});
