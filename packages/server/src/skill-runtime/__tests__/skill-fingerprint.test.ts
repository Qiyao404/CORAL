import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

/**
 * 技能的内容哈希与"全部已注册技能的总指纹"（2026-12-18，运行启动快照的地基）。
 * 技能热重载很快，任务跑到一半技能可能换了版本——事后要能回答"这一跑用的是哪一版技能"。
 */

const tmp = mkdtempSync(join(tmpdir(), 'coral-skill-fp-'));
const skillsDir = join(tmp, 'skills');
const { FilesystemSkillRegistry } = await import('../filesystem-registry.js');

const SKILL = (name: string, extra = '') => `---\nname: ${name}\nversion: "1.0.0"\ndescription: 测试技能 ${name}\nexecution_mode: llm_only\n---\n\n# ${name}\n\n正文${extra}\n`;
/** 写一个文件（自动建目录）；返回相对 skills 目录的路径 */
const put = (rel: string, text: string) => {
  const abs = join(skillsDir, rel);
  mkdirSync(join(abs, '..'), { recursive: true });
  writeFileSync(abs, text);
  return abs;
};
/** 两个技能的初始状态：alpha 带一个脚本，beta 只有清单 */
const resetSkills = () => {
  rmSync(skillsDir, { recursive: true, force: true });
  put('alpha/SKILL.md', SKILL('alpha'));
  put('alpha/scripts/main.mjs', "console.log('v1');\n");
  put('beta/SKILL.md', SKILL('beta'));
};
const load = async () => {
  const reg = new FilesystemSkillRegistry(skillsDir);
  await reg.reloadAll();
  return reg;
};

afterAll(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }));

describe('技能内容哈希', () => {
  it('每个技能都有内容哈希（覆盖清单、脚本等全部文件）；两次加载相同', async () => {
    resetSkills();
    const reg = await load();
    const alpha = reg.getByName('alpha')!;
    expect(alpha.contentHash).toMatch(/^[0-9a-f]{64}$/);
    expect(alpha.contentHash).not.toBe(alpha.fileHash); // 清单自身的哈希与整包哈希不是一回事
    await reg.reloadAll();
    expect(reg.getByName('alpha')!.contentHash).toBe(alpha.contentHash);
  });

  it('只改脚本、SKILL.md 一个字节没动 → 内容哈希变了（技能的版本不只在清单里）', async () => {
    resetSkills();
    const reg = await load();
    const before = reg.getByName('alpha')!;
    put('alpha/scripts/main.mjs', "console.log('v2');\n");
    await reg.reloadSkill('alpha');
    const after = reg.getByName('alpha')!;
    expect(after.fileHash).toBe(before.fileHash); // 前提：清单确实没变
    expect(after.contentHash).not.toBe(before.contentHash);
  });

  it('历史备份、依赖、缓存目录不算内容；别的技能变了，不影响这个技能的内容哈希', async () => {
    resetSkills();
    const reg = await load();
    const betaBefore = reg.getByName('beta')!.contentHash;
    const alphaBefore = reg.getByName('alpha')!.contentHash;
    put('beta/.history/old.md', '旧版本备份');
    put('beta/node_modules/dep/index.js', '// 依赖');
    put('beta/__pycache__/x.cpython.pyc', '缓存');
    put('alpha/SKILL.md', SKILL('alpha', '（改）'));
    await reg.reloadAll();
    expect(reg.getByName('beta')!.contentHash).toBe(betaBefore);
    expect(reg.getByName('alpha')!.contentHash).not.toBe(alphaBefore);
  });
});

describe('全部已注册技能的总指纹', () => {
  it('两次计算相同；任何一个技能变了 → 变；变回去 → 回到原来的值（只看内容，不看文件时间）', async () => {
    resetSkills();
    let reg = await load();
    const fp1 = reg.fingerprint();
    expect(fp1).toMatch(/^[0-9a-f]{64}$/);
    expect(reg.fingerprint()).toBe(fp1);

    put('beta/scripts/extra.mjs', '// 新增一个脚本\n');
    reg = await load();
    const fp2 = reg.fingerprint();
    expect(fp2).not.toBe(fp1);

    put('beta/SKILL.md', SKILL('beta', '（改）'));
    reg = await load();
    expect(reg.fingerprint()).not.toBe(fp2);

    put('beta/SKILL.md', SKILL('beta'));
    reg = await load();
    expect(reg.fingerprint()).toBe(fp2);
  });

  it('没有技能时也有确定的指纹（空集的哈希），不是空串', async () => {
    const empty = new FilesystemSkillRegistry(join(tmp, 'empty-skills'));
    await empty.reloadAll();
    expect(empty.fingerprint()).toMatch(/^[0-9a-f]{64}$/);
    expect(empty.fingerprint()).not.toBe((await load()).fingerprint());
  });
});
