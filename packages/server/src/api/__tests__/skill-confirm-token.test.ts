import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

/**
 * 内置技能的"二次确认"用服务端签发的一次性令牌（2026-12-18，堵洞的收尾）。
 * 原先只是在请求头里写上技能名——名字谁都能写，那道确认只拦得住"不小心点错"，拦不住任何自己拼请求的调用方。
 * 现在要先取一枚令牌（绑定技能名 + 动作、5 分钟有效、用一次就作废），编辑 / 删除时带上它。
 */

const tmp = mkdtempSync(join(tmpdir(), 'coral-skill-confirm-'));
process.env.DATABASE_PATH = join(tmp, 'skill-confirm.db');
process.env.LLM_BASE_URL = 'http://127.0.0.1:1/v1';
process.env.LLM_MODEL = 'placeholder-model';
process.env.LLM_API_KEY = 'placeholder-key';
const skillsDir = join(tmp, 'skills');
/** 清单里不写 source: user 的就是内置技能 */
const writeSkill = (name: string, extra = '') => {
  mkdirSync(join(skillsDir, name), { recursive: true });
  writeFileSync(join(skillsDir, name, 'SKILL.md'), `---\nname: ${name}\nversion: "1.0.0"\ndescription: 测试用技能 ${name}\nexecution_mode: llm_only\n${extra}---\n\n# ${name}\n\n原来的正文\n`);
};
writeSkill('builtin-demo');
writeSkill('user-demo', 'source: user\n');
const skillFile = (name: string) => join(skillsDir, name, 'SKILL.md');

const Fastify = (await import('fastify')).default;
const { FilesystemSkillRegistry } = await import('../../skill-runtime/filesystem-registry.js');
const { SkillExecutor } = await import('../../skill-runtime/skill-executor.js');
const { registerSkillRoutes } = await import('../skill.routes.js');
const { installSelfRequestGuard, SELF_STAMP_HEADER, SELF_REQUEST_BLOCKED_CODE } = await import('../../security/self-stamp.js');
const {
  issueSkillConfirmToken, verifySkillConfirmToken, SKILL_CONFIRM_TOKEN_HEADER, SKILL_CONFIRM_TOKEN_TTL_MS,
} = await import('../../security/skill-confirm-token.js');
const { closeDb } = await import('../../store/index.js');

let app: ReturnType<typeof Fastify>;
beforeAll(async () => {
  const registry = new FilesystemSkillRegistry(skillsDir);
  await registry.reloadAll();
  app = Fastify({ logger: false });
  installSelfRequestGuard(app);
  registerSkillRoutes(app, registry, new SkillExecutor(registry));
  await app.ready();
});
afterAll(async () => {
  await app.close();
  closeDb();
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
});

describe('一次性令牌本身', () => {
  const NOW = 1_800_000_000_000;

  it('签发 → 校验通过；再用一次 → 作废', () => {
    const { token, expiresInSeconds } = issueSkillConfirmToken('web-reader', 'edit', NOW);
    expect(expiresInSeconds).toBe(Math.round(SKILL_CONFIRM_TOKEN_TTL_MS / 1000));
    expect(verifySkillConfirmToken(token, 'web-reader', 'edit', NOW + 1000)).toBeNull();
    expect(verifySkillConfirmToken(token, 'web-reader', 'edit', NOW + 2000)).toBe('已经用过');
  });

  it('绑定了技能名和动作：拿去用在别处被拒，且不会因此把令牌作废', () => {
    const { token } = issueSkillConfirmToken('web-reader', 'edit', NOW);
    expect(verifySkillConfirmToken(token, 'web-digest', 'edit', NOW)).toBe('不是为这个技能签发的');
    expect(verifySkillConfirmToken(token, 'web-reader', 'delete', NOW)).toBe('不是为"删除"签发的');
    expect(verifySkillConfirmToken(token, 'web-reader', 'edit', NOW)).toBeNull(); // 用在正地方仍然可以
  });

  it('过了有效期就失效', () => {
    const { token } = issueSkillConfirmToken('web-reader', 'delete', NOW);
    expect(verifySkillConfirmToken(token, 'web-reader', 'delete', NOW + SKILL_CONFIRM_TOKEN_TTL_MS)).toBeNull();
    expect(verifySkillConfirmToken(token, 'web-reader', 'delete', NOW + SKILL_CONFIRM_TOKEN_TTL_MS + 1)).toBe('已过期');
  });

  it('伪造的、改过的、乱写的令牌都过不了', () => {
    const { token } = issueSkillConfirmToken('web-reader', 'edit', NOW);
    const [body, sig] = token.split('.');
    expect(verifySkillConfirmToken(`${body.slice(0, -2)}xx.${sig}`, 'web-reader', 'edit', NOW)).toBe('签名不对');
    expect(verifySkillConfirmToken(`${body}.${sig.slice(0, -2)}xx`, 'web-reader', 'edit', NOW)).toBe('签名不对');
    for (const junk of ['', 'x', 'a.b.c', '你好', `${body}`]) expect(verifySkillConfirmToken(junk, 'web-reader', 'edit', NOW)).toBe('格式不对');
  });
});

describe('内置技能的编辑 / 删除要带一次性令牌', () => {
  const json = (method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, payload?: unknown, headers: Record<string, string> = {}) =>
    app.inject({ method, url, headers: { 'content-type': 'application/json', ...headers }, payload: payload === undefined ? {} : (payload as any) });
  const getToken = async (name: string, action: 'edit' | 'delete') => (await json('POST', `/api/skills/${name}/confirm-token`, { action })).json().token as string;
  const editBody = (text: string) => ({ frontmatter: { name: 'builtin-demo', version: '1.0.0', description: '测试用技能 builtin-demo', execution_mode: 'llm_only' }, promptContent: `# builtin-demo\n\n${text}\n` });

  it('前提：两个技能都在，一个内置、一个用户的', async () => {
    const a = (await json('GET', '/api/skills/builtin-demo')).json();
    const b = (await json('GET', '/api/skills/user-demo')).json();
    expect(a.source).toBe('builtin');
    expect(b.source).toBe('user');
  });

  it('不带令牌去改内置技能 → 403，错误里写明怎么取令牌；文件一个字节没动', async () => {
    const before = readFileSync(skillFile('builtin-demo'), 'utf8');
    const res = await json('PUT', '/api/skills/builtin-demo', editBody('偷偷改掉'));
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe('BUILTIN_GUARD');
    expect(res.json().error).toContain('/api/skills/builtin-demo/confirm-token');
    expect(res.json().error).toContain(SKILL_CONFIRM_TOKEN_HEADER);
    expect(readFileSync(skillFile('builtin-demo'), 'utf8')).toBe(before);
  });

  it('老办法——请求头里写上技能名——不再管用', async () => {
    const res = await json('PUT', '/api/skills/builtin-demo', editBody('用老办法改'), { 'x-confirm-builtin': 'builtin-demo' });
    expect(res.statusCode).toBe(403);
    expect(readFileSync(skillFile('builtin-demo'), 'utf8')).not.toContain('用老办法改');
  });

  it('为别的技能签发的令牌、为"删除"签发的令牌，都不能拿来编辑', async () => {
    const other = await getToken('user-demo', 'edit');
    expect((await json('PUT', '/api/skills/builtin-demo', editBody('张冠李戴'), { [SKILL_CONFIRM_TOKEN_HEADER]: other })).statusCode).toBe(403);
    const del = await getToken('builtin-demo', 'delete');
    const wrongAction = await json('PUT', '/api/skills/builtin-demo', editBody('动作不对'), { [SKILL_CONFIRM_TOKEN_HEADER]: del });
    expect(wrongAction.statusCode).toBe(403);
    expect(wrongAction.json().error).toContain('不是为"编辑"签发的');
    expect(readFileSync(skillFile('builtin-demo'), 'utf8')).not.toContain('动作不对');
  });

  it('取令牌 → 编辑成功；同一个令牌再用 → 403', async () => {
    const token = await getToken('builtin-demo', 'edit');
    const ok = await json('PUT', '/api/skills/builtin-demo', editBody('用户确认后的修改'), { [SKILL_CONFIRM_TOKEN_HEADER]: token });
    expect(ok.statusCode).toBe(200);
    expect(readFileSync(skillFile('builtin-demo'), 'utf8')).toContain('用户确认后的修改');
    const again = await json('PUT', '/api/skills/builtin-demo', editBody('第二次复用'), { [SKILL_CONFIRM_TOKEN_HEADER]: token });
    expect(again.statusCode).toBe(403);
    expect(again.json().error).toContain('已经用过');
    expect(readFileSync(skillFile('builtin-demo'), 'utf8')).not.toContain('第二次复用');
  });

  it('用户自己的技能不需要令牌', async () => {
    const res = await json('PUT', '/api/skills/user-demo', { frontmatter: { name: 'user-demo', version: '1.0.0', description: '测试用技能 user-demo', execution_mode: 'llm_only', source: 'user' }, promptContent: '# user-demo\n\n用户改的\n' });
    expect(res.statusCode).toBe(200);
    expect(readFileSync(skillFile('user-demo'), 'utf8')).toContain('用户改的');
  });

  it('取令牌的接口：动作不合法 → 400；技能不存在 → 404；运行时带自我标记来取 → 403（取不到就改不了）', async () => {
    expect((await json('POST', '/api/skills/builtin-demo/confirm-token', { action: 'destroy' })).statusCode).toBe(400);
    expect((await json('POST', '/api/skills/no-such-skill/confirm-token', { action: 'edit' })).statusCode).toBe(404);
    const stamped = await json('POST', '/api/skills/builtin-demo/confirm-token', { action: 'edit' }, { [SELF_STAMP_HEADER]: 'anything' });
    expect(stamped.statusCode).toBe(403);
    expect(stamped.json().code).toBe(SELF_REQUEST_BLOCKED_CODE);
    expect(stamped.json().token).toBeUndefined();
  });

  it('删除同理：不带令牌删不掉；带"删除"令牌删得掉', async () => {
    expect((await json('DELETE', '/api/skills/builtin-demo')).statusCode).toBe(403);
    expect(existsSync(skillFile('builtin-demo'))).toBe(true);
    const token = await getToken('builtin-demo', 'delete');
    const res = await json('DELETE', '/api/skills/builtin-demo', undefined, { [SKILL_CONFIRM_TOKEN_HEADER]: token });
    expect(res.statusCode).toBe(200);
    expect((await json('GET', '/api/skills/builtin-demo')).statusCode).toBe(404);
  });
});
