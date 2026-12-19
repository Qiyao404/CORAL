import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

/**
 * 技能修订守卫（2026-12-20）：修订一份已有的技能时，清单里的效果声明只许保留，不许悄悄丢掉。
 *
 * 背景：一次"平台推荐、用户接受"的技能修订，把清单里的 brings_external_content 整行丢了——
 * 界面上一切正常，但搜到的内容从此写进记忆不再带"外部来源"。另两行（accepts_code / sandboxed）更要紧：
 * 丢掉 accepts_code 等于让模型代码绕过人工审批。
 *
 * 守卫在落盘函数里（skill-writer.ts 的 writeSkillAtomic），所以编辑接口、技能生成器的覆盖提交、习惯晋升
 * 三条路都过它；导入是另一套换目录的代码，自己带着同一条检查。这里从编辑接口进来验证一遍。
 */

const tmp = mkdtempSync(join(tmpdir(), 'coral-skill-revision-'));
process.env.DATABASE_PATH = join(tmp, 'skill-revision.db');
process.env.LLM_BASE_URL = 'http://127.0.0.1:1/v1';
process.env.LLM_MODEL = 'placeholder-model';
process.env.LLM_API_KEY = 'placeholder-key';
const skillsDir = join(tmp, 'skills');
process.env.SKILLS_DIR = skillsDir;   // 导入接口从平台配置里取技能目录 → 指到临时目录，不碰真实技能库
/** 清单里不写 source: user 的就是内置技能 */
const writeSkill = (name: string, extra = '') => {
  mkdirSync(join(skillsDir, name), { recursive: true });
  writeFileSync(join(skillsDir, name, 'SKILL.md'), `---\nname: ${name}\nversion: "1.0.0"\ndescription: 测试用技能 ${name}\nexecution_mode: llm_only\n${extra}---\n\n# ${name}\n\n原来的正文\n`);
};
writeSkill('user-search', 'source: user\nbrings_external_content: true\n');
writeSkill('builtin-code', 'accepts_code: true\nsandboxed: true\n');
// 回滚用：当前版本带着声明，历史里有一版没有声明的旧版本
writeSkill('rollback-demo', 'source: user\nbrings_external_content: true\n');
mkdirSync(join(skillsDir, 'rollback-demo', '.history'));
writeFileSync(join(skillsDir, 'rollback-demo', '.history', 'old.md'), '---\nname: rollback-demo\nversion: "0.9.0"\ndescription: 测试用技能 rollback-demo\nexecution_mode: llm_only\nsource: user\n---\n\n# rollback-demo\n\n旧版正文\n', 'utf-8');
const skillFile = (name: string) => join(skillsDir, name, 'SKILL.md');

const Fastify = (await import('fastify')).default;
const { FilesystemSkillRegistry } = await import('../../skill-runtime/filesystem-registry.js');
const { SkillExecutor } = await import('../../skill-runtime/skill-executor.js');
const { registerSkillRoutes } = await import('../skill.routes.js');
const { registerSkillImportRoutes } = await import('../skill-import.routes.js');
const { registerSkillBuilderRoutes } = await import('../skill-builder.routes.js');
const { registerEvolutionRoutes } = await import('../evolution.routes.js');
const { issueSkillConfirmToken, SKILL_CONFIRM_TOKEN_HEADER } = await import('../../security/skill-confirm-token.js');
const { SkillEffectsDroppedError } = await import('../../skill-runtime/skill-writer.js');
const { closeDb } = await import('../../store/index.js');

/** 裁决接口收到的参数（替身服务只负责记下来） */
const decided: Array<{ id: string; accept: boolean; opts: unknown }> = [];

let app: ReturnType<typeof Fastify>;
beforeAll(async () => {
  const registry = new FilesystemSkillRegistry(skillsDir);
  await registry.reloadAll();
  app = Fastify({ logger: false });
  registerSkillRoutes(app, registry, new SkillExecutor(registry));
  registerSkillImportRoutes(app, registry);
  // 生成器的真服务会把会话写进真实数据目录，这里用一个只会"提交"的替身，只验证接口怎么回这种错误
  registerSkillBuilderRoutes(app as any, {
    commitSession: async () => { throw new SkillEffectsDroppedError('some-skill', ['accepts_code']); },
  } as any);
  // 进化提议的真服务要连模型；这里只需要看接口把"明确允许"怎么传下去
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

describe('修订技能：把效果声明弄丢的保存被拒', () => {
  const json = (method: 'GET' | 'POST' | 'PUT', url: string, payload?: unknown, headers: Record<string, string> = {}) =>
    app.inject({ method, url, headers: { 'content-type': 'application/json', ...headers }, payload: payload === undefined ? {} : (payload as any) });
  /** 一次"平台推荐、用户接受"式的修订：整份清单按新版重写 */
  const revision = (name: string, frontmatter: Record<string, unknown>) => ({ frontmatter: { name, version: '2.0.0', description: `测试用技能 ${name}（修订版）`, execution_mode: 'llm_only', ...frontmatter }, promptContent: `# ${name}\n\n修订后的正文\n` });

  it('前提：两个技能的声明都读得到（一个用户的、一个内置的）', async () => {
    const a = (await json('GET', '/api/skills/user-search')).json();
    const b = (await json('GET', '/api/skills/builtin-code')).json();
    expect(a.source).toBe('user');
    expect(a.frontmatter.brings_external_content).toBe(true);
    expect(b.source).toBe('builtin');
    expect(b.frontmatter.accepts_code).toBe(true);
    expect(b.frontmatter.sandboxed).toBe(true);
  });

  it('用户技能：修订丢了 brings_external_content → 400 + SKILL_EFFECTS_DROPPED，错误里点名；文件一个字节没动', async () => {
    const before = readFileSync(skillFile('user-search'), 'utf-8');
    const res = await json('PUT', '/api/skills/user-search', revision('user-search', { source: 'user' }));
    expect(res.statusCode).toBe(400);
    const body = res.json();
    expect(body.code).toBe('SKILL_EFFECTS_DROPPED');
    expect(body.dropped).toEqual(['brings_external_content']);
    expect(body.error).toContain('brings_external_content');
    expect(readFileSync(skillFile('user-search'), 'utf-8')).toBe(before);
    expect(existsSync(join(skillsDir, '.history', 'user-search'))).toBe(false);
  });

  it('声明原样保留 → 200；新版本号与正文生效，旧版进了 .history', async () => {
    const before = readFileSync(skillFile('user-search'), 'utf-8');
    const res = await json('PUT', '/api/skills/user-search', revision('user-search', { source: 'user', brings_external_content: true }));
    expect(res.statusCode).toBe(200);
    expect(res.json().skill.version).toBe('2.0.0');
    expect(res.json().skill.promptContent).toContain('修订后的正文');
    expect(existsSync(join(skillsDir, '.history', 'user-search'))).toBe(true);
    expect(readFileSync(skillFile('user-search'), 'utf-8')).not.toBe(before);
  });

  it('明确允许（allowEffectDrop: true）→ 放行，声明按新版走', async () => {
    const res = await json('PUT', '/api/skills/user-search', { ...revision('user-search', { source: 'user' }), allowEffectDrop: true });
    expect(res.statusCode).toBe(200);
    expect(res.json().skill.bringsExternalContent).toBe(false);
  });

  it('内置技能：带了正确的一次性令牌，丢了声明照样被拒（令牌证明"用户确认要改"，不证明"可以顺手拆掉防护"）', async () => {
    const before = readFileSync(skillFile('builtin-code'), 'utf-8');
    const token = issueSkillConfirmToken('builtin-code', 'edit').token;
    const res = await json('PUT', '/api/skills/builtin-code', revision('builtin-code', {}), { [SKILL_CONFIRM_TOKEN_HEADER]: token });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('SKILL_EFFECTS_DROPPED');
    expect(res.json().dropped).toEqual(['accepts_code', 'sandboxed']);
    expect(res.json().error).toContain('accepts_code');
    expect(res.json().error).toContain('sandboxed');
    expect(readFileSync(skillFile('builtin-code'), 'utf-8')).toBe(before);
  });

  it('allowEffectDrop 不是布尔 true 就不算"明确允许"（字符串 "true" 不行）', async () => {
    const before = readFileSync(skillFile('builtin-code'), 'utf-8');
    const token = issueSkillConfirmToken('builtin-code', 'edit').token;
    const res = await json('PUT', '/api/skills/builtin-code', { ...revision('builtin-code', { accepts_code: true }), allowEffectDrop: 'true' }, { [SKILL_CONFIRM_TOKEN_HEADER]: token });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('SKILL_EFFECTS_DROPPED');
    expect(res.json().dropped).toEqual(['sandboxed']);
    expect(readFileSync(skillFile('builtin-code'), 'utf-8')).toBe(before);
  });
});

describe('导入接口：覆盖导入的新版丢了效果声明', () => {
  const json = (method: 'POST', url: string, payload?: unknown) =>
    app.inject({ method, url, headers: { 'content-type': 'application/json' }, payload: payload as any });
  /** 导入源里的一个技能；extra 是声明那几行 */
  const source = (version: string, extra: string) => {
    const dir = join(tmp, `import-src-${version}`, 'api-import-skill');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), `---\nname: api-import-skill\nversion: "${version}"\ndescription: 从外部导入的技能\nexecution_mode: script\nscript_entry: scripts/main.mjs\n${extra}---\n\n# body`, 'utf-8');
    return dir;
  };
  const DECLS = 'accepts_code: true\nsandboxed: true\nbrings_external_content: true\n';

  it('前提：第一次导入成功，声明都在', async () => {
    const res = await json('POST', '/api/skills/import', { source: source('1.0.0', DECLS) });
    expect(res.json().imported).toBe(1);
    expect(readFileSync(skillFile('api-import-skill'), 'utf-8')).toContain('brings_external_content: true');
  });

  it('覆盖导入丢了声明 → 这个技能算失败（failed 计数 1），报告里点名；已装的技能一个字节没动', async () => {
    const before = readFileSync(skillFile('api-import-skill'), 'utf-8');
    const res = await json('POST', '/api/skills/import', { source: source('2.0.0', ''), overwrite: true });
    const body = res.json();
    expect(body.imported).toBe(0);
    expect(body.failed).toBe(1);
    expect(body.reports[0].status).toBe('failed');
    expect(body.reports[0].error).toContain('accepts_code');
    expect(body.reports[0].error).toContain('brings_external_content');
    expect(readFileSync(skillFile('api-import-skill'), 'utf-8')).toBe(before);
  });

  it('allowEffectDrop: true（明确允许）→ 导入成功，声明按新版走', async () => {
    const res = await json('POST', '/api/skills/import', { source: source('3.0.0', ''), overwrite: true, allowEffectDrop: true });
    expect(res.json().imported).toBe(1);
    expect(readFileSync(skillFile('api-import-skill'), 'utf-8')).not.toContain('brings_external_content');
  });
});

describe('技能生成器的覆盖提交：丢了声明的错误带着错误码回去', () => {
  it('落盘函数拒绝的错误 → 400 + SKILL_EFFECTS_DROPPED + 丢了哪几行（界面据此提示，而不是当成一般保存失败）', async () => {
    const res = await app.inject({ method: 'POST', url: '/api/skill-builder/sessions/any-session/commit?overwrite=true', headers: { 'content-type': 'application/json' }, payload: {} });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('SKILL_EFFECTS_DROPPED');
    expect(res.json().dropped).toEqual(['accepts_code']);
    expect(res.json().error).toContain('accepts_code');
  });
});

describe('回滚接口：要恢复的旧版本没有效果声明', () => {
  const post = (url: string, payload: unknown) => app.inject({ method: 'POST', url, headers: { 'content-type': 'application/json' }, payload: payload as any });

  it('前提：技能当前带着声明，历史里那版旧的没有', async () => {
    expect(readFileSync(skillFile('rollback-demo'), 'utf-8')).toContain('brings_external_content: true');
    const list = await app.inject({ method: 'GET', url: '/api/skills/rollback-demo/history' });
    expect(list.statusCode).toBe(200);
    expect(list.json().versions.some((v: any) => String(v.file ?? v.name ?? '').includes('old.md') || JSON.stringify(v).includes('旧版正文'))).toBe(true);
  });

  it('回滚到旧版本 → 400 + SKILL_EFFECTS_DROPPED，错误里点名；当前清单一个字节没动，没有产生回滚备份', async () => {
    const before = readFileSync(skillFile('rollback-demo'), 'utf-8');
    const res = await post('/api/skills/rollback-demo/rollback', { file: 'old.md' });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('SKILL_EFFECTS_DROPPED');
    expect(res.json().dropped).toEqual(['brings_external_content']);
    expect(res.json().error).toContain('brings_external_content');
    expect(readFileSync(skillFile('rollback-demo'), 'utf-8')).toBe(before);
    expect(readdirSync(join(skillsDir, 'rollback-demo', '.history'))).toEqual(['old.md']);
  });

  it('allowEffectDrop: true（明确允许）→ 回滚成功，回到旧版本', async () => {
    // 字符串 "true" 不算数：先确认它仍被拒，再确认布尔 true 放行
    const before = readFileSync(skillFile('rollback-demo'), 'utf-8');
    const strict = await post('/api/skills/rollback-demo/rollback', { file: 'old.md', allowEffectDrop: 'true' });
    expect(strict.statusCode).toBe(400);
    expect(readFileSync(skillFile('rollback-demo'), 'utf-8')).toBe(before);

    const res = await post('/api/skills/rollback-demo/rollback', { file: 'old.md', allowEffectDrop: true });
    expect(res.statusCode).toBe(200);
    expect(readFileSync(skillFile('rollback-demo'), 'utf-8')).toContain('旧版正文');
  });

  it('历史版本不存在 → 还是原来的 404（守卫只管丢声明这一种情况）', async () => {
    const res = await post('/api/skills/rollback-demo/rollback', { file: 'nope.md' });
    expect(res.statusCode).toBe(404);
  });
});

describe('裁决接口：把"明确允许"原样传给服务', () => {
  const post = (payload: unknown) => app.inject({ method: 'POST', url: '/api/evolution/proposals/p-1/decide', headers: { 'content-type': 'application/json' }, payload: payload as any });

  it('没写 / 不是布尔 true → 传下去的都是 false；布尔 true → true', async () => {
    decided.length = 0;
    expect((await post({ accept: true })).statusCode).toBe(200);
    expect((await post({ accept: true, allowEffectDrop: 'true' })).statusCode).toBe(200);
    expect((await post({ accept: true, allowEffectDrop: true })).statusCode).toBe(200);
    expect(decided.map(d => d.opts)).toEqual([{ allowEffectDrop: false }, { allowEffectDrop: false }, { allowEffectDrop: true }]);
  });
});
