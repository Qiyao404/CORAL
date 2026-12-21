import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

/**
 * 技能提议的"改动说明"接口（2026-12-21）：采纳之前，界面来取平台算出来的事实。只读——不落盘、不裁决。
 * 平台配置在 import 时读环境变量，所以先把技能目录指到临时目录，再动态 import。
 */

const tmp = mkdtempSync(join(tmpdir(), 'coral-evo-explain-'));
process.env.DATABASE_PATH = join(tmp, 'evo-explain.db');
process.env.LLM_BASE_URL = 'http://127.0.0.1:1/v1';
process.env.LLM_MODEL = 'placeholder-model';
process.env.LLM_API_KEY = 'placeholder-key';
const skillsDir = join(tmp, 'skills');
process.env.SKILLS_DIR = skillsDir;

const CURRENT = '---\nname: demo-skill\nversion: "1.0.0"\ndescription: "Demo"\nexecution_mode: llm_only\n---\n\n# demo\n\n正文。\n';
const proposals = [
  { id: 'p-rev', kind: 'skill_revision', runId: 'r1', skillName: 'demo-skill', rationale: '改了简介', content: CURRENT.replace('description: "Demo"', 'description: "Demo (changed)"'), status: 'pending', createdAt: '2026-12-21T00:00:00.000Z' },
  { id: 'p-memory', kind: 'memory_rewrite', runId: 'r1', skillName: 'demo-skill', rationale: '整理记忆', content: '记忆内容', status: 'pending', createdAt: '2026-12-21T00:00:01.000Z' },
];
/** 替身服务只负责"列出提议"和"记下有没有人裁决" */
const decided: unknown[] = [];
const fakeEvolution = {
  list: () => proposals,
  decide: async (...args: unknown[]) => { decided.push(args); return { ok: true, message: '替身' }; },
};

const Fastify = (await import('fastify')).default;
const { registerEvolutionRoutes } = await import('../evolution.routes.js');

let app: ReturnType<typeof Fastify>;
beforeAll(async () => {
  mkdirSync(join(skillsDir, 'demo-skill'), { recursive: true });
  writeFileSync(join(skillsDir, 'demo-skill', 'SKILL.md'), CURRENT, 'utf-8');
  app = Fastify({ logger: false });
  registerEvolutionRoutes(app as any, fakeEvolution as any);
  await app.ready();
});
afterAll(async () => {
  await app.close();
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
});

const get = (url: string) => app.inject({ method: 'GET', url });

describe('技能提议的改动说明接口', () => {
  it('技能修订提议：返回改动说明——模型看得到的部分变了，新旧简介都在', async () => {
    const r = await get('/api/evolution/proposals/p-rev/explain');
    expect(r.statusCode).toBe(200);
    expect(r.json().explanation).toMatchObject({ kind: 'skill_revision', skillName: 'demo-skill', modelVisible: true });
    expect(r.json().explanation.before.description).toBe('Demo');
    expect(r.json().explanation.after.description).toBe('Demo (changed)');
  });

  it('提议不存在 → 404', async () => {
    const r = await get('/api/evolution/proposals/no-such/explain');
    expect(r.statusCode).toBe(404);
    expect(r.json().error).toContain('不存在');
  });

  it('记忆改写 / 画像增补类没有改动说明 → 400，说清只有哪两类有', async () => {
    const r = await get('/api/evolution/proposals/p-memory/explain');
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toContain('技能修订');
  });

  it('只读：取说明不会触发采纳或拒绝', async () => {
    decided.length = 0;
    await get('/api/evolution/proposals/p-rev/explain');
    expect(decided).toEqual([]);
  });
});
