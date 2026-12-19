import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, rmSync, existsSync, readFileSync, readdirSync, mkdirSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import matter from 'gray-matter';
import {
  validateSkillName,
  buildSkillMd,
  writeSkillAtomic,
  moveToTrash,
  SkillExistsError,
  SkillNameInvalidError,
  PathTraversalError,
  SkillEffectsDroppedError,
} from '../skill-writer.js';
import { declaredEffects, droppedEffectDeclarations } from '../skill-effects.js';

const tmp = mkdtempSync(join(tmpdir(), 'coral-writer-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function payload(name = 'my-skill') {
  return {
    frontmatter: {
      name,
      version: '1.0.0',
      description: '测试技能',
      execution_mode: 'llm_only',
    },
    promptContent: '# 我的技能\n\n你是一个专家。',
  };
}

describe('validateSkillName — kebab-case 与路径穿越守卫（M0-7）', () => {
  it('合法名称通过', () => {
    expect(() => validateSkillName('my-skill')).not.toThrow();
    expect(() => validateSkillName('a1')).not.toThrow();
    expect(() => validateSkillName('policy-scraper-2')).not.toThrow();
  });

  it('非法格式 → SkillNameInvalidError', () => {
    const cases = ['', 'A-UP', 'Upper', 'has_underscore', 'has space', '-start-dash', 'x', 'a'.repeat(50)];
    for (const name of cases) {
      expect(() => validateSkillName(name), `name="${name}"`).toThrow(SkillNameInvalidError);
    }
  });

  it('路径穿越攻击 → PathTraversalError', () => {
    for (const evil of ['../etc', 'a/b', 'a\\b', '..', '/abs/path', 'C:\\abs', 'my..skill']) {
      expect(() => validateSkillName(evil), `name="${evil}"`).toThrow(PathTraversalError);
    }
  });
});

describe('buildSkillMd / writeSkillAtomic — 落盘与回读', () => {
  it('buildSkillMd 产出可被 gray-matter 解析回的 SKILL.md', () => {
    const p = payload();
    const md = buildSkillMd(p);
    expect(md.startsWith('---')).toBe(true);

    const parsed = matter(md);
    expect(parsed.data.name).toBe('my-skill');
    expect(parsed.data.execution_mode).toBe('llm_only');
    expect(parsed.content.trim().startsWith('# 我的技能')).toBe(true);
  });

  it('缺必填字段 → 抛错不落盘', () => {
    expect(() => buildSkillMd({ frontmatter: { name: 'x' }, promptContent: 'p' })).toThrow(/必填/);
  });

  it('写入新技能 → 目录与文件存在；重名不覆盖 → SkillExistsError', () => {
    const dir = writeSkillAtomic(tmp, 'fresh-skill', payload('fresh-skill'));
    expect(existsSync(join(dir, 'SKILL.md'))).toBe(true);

    expect(() => writeSkillAtomic(tmp, 'fresh-skill', payload('fresh-skill'))).toThrow(SkillExistsError);
  });

  it('overwrite: true → 替换并自动备份旧版到 skills/.history/<name>/<ts>/（目标目录之外）', () => {
    const dir = join(tmp, 'fresh-skill');
    const original = readFileSync(join(dir, 'SKILL.md'), 'utf-8');

    writeSkillAtomic(tmp, 'fresh-skill', { ...payload('fresh-skill'), promptContent: '# v2 内容' }, { overwrite: true });

    const updated = readFileSync(join(dir, 'SKILL.md'), 'utf-8');
    expect(updated).not.toBe(original);
    expect(updated).toContain('# v2 内容');

    // v1 bug 修复验证：备份在目标目录之外的集中 .history 下，且不会被随后的目录替换删除
    const historyRoot = join(tmp, '.history', 'fresh-skill');
    expect(existsSync(historyRoot)).toBe(true);
    const tsDirs = readdirSync(historyRoot);
    expect(tsDirs.length).toBeGreaterThan(0);
    const backup = readFileSync(join(historyRoot, tsDirs[0], 'SKILL.md'), 'utf-8');
    expect(backup).toBe(original); // 备份的正是被替换前的版本
    // 技能目录内不再有 .history（避免触发 watcher）
    expect(existsSync(join(dir, '.history'))).toBe(false);
  });

  it('脚本模式同时落盘 scripts/ 入口', () => {
    const dir = writeSkillAtomic(tmp, 'scripted-skill', {
      frontmatter: {
        name: 'scripted-skill',
        version: '1.0.0',
        description: 'd',
        execution_mode: 'script',
      },
      promptContent: 'p',
      scriptContent: 'print("hi")',
      scriptEntry: 'scripts/main.py',
    });
    expect(existsSync(join(dir, 'scripts', 'main.py'))).toBe(true);
  });

  it('非法脚本入口路径（..）→ PathTraversalError', () => {
    expect(() =>
      writeSkillAtomic(tmp, 'evil-entry', {
        ...payload('evil-entry'),
        scriptContent: 'x',
        scriptEntry: '../evil.py',
      })
    ).toThrow(PathTraversalError);
  });
});

describe('moveToTrash — 物理删除走回收站', () => {
  it('目录被移动到 .trash/<name>-<ts>/ 下，原位置消失', () => {
    writeSkillAtomic(tmp, 'trash-me', payload('trash-me'));
    const trashedTo = moveToTrash(tmp, 'trash-me');

    expect(existsSync(join(tmp, 'trash-me'))).toBe(false);
    expect(trashedTo).toContain(join(tmp, '.trash'));
    expect(existsSync(trashedTo)).toBe(true);
  });

  it('不存在的技能 → 抛错', () => {
    expect(() => moveToTrash(tmp, 'never-exists')).toThrow(/不存在/);
  });
});

describe('覆盖已有技能：效果声明不许在修订里丢掉', () => {
  /**
   * 背景（2026-12-20）：一次"平台推荐、用户接受"的技能修订，把清单里的 brings_external_content 整行丢了。
   * 这三行不是普通元数据——accepts_code / sandboxed 决定模型代码是自动执行还是要人工审批，
   * brings_external_content 决定搜到的内容写进记忆时带不带"外部来源"。修订时顺手丢掉，防护就没了，
   * 而界面上看不出任何异常。所以：覆盖已有的技能时，这些行只许保留（或新增）。
   */

  const EFFECTS = ['accepts_code', 'sandboxed', 'brings_external_content'];
  const skillWith = (name: string, effects: string[]) => ({
    ...payload(name),
    frontmatter: {
      ...payload(name).frontmatter,
      execution_mode: 'script',
      ...Object.fromEntries(effects.map(e => [e, true])),
    },
  });
  const mdOf = (name: string) => join(tmp, name, 'SKILL.md');
  /** 落盘函数的临时目录（skills/.tmp.<name>.<时间戳>）：被拒时一个都不该留下 */
  const tmpDirs = (name: string) => readdirSync(tmp).filter(f => f.startsWith(`.tmp.${name}`));

  for (const effect of EFFECTS) {
    it(`修订后的清单里没有 ${effect} → 抛 SkillEffectsDroppedError；文件一个字节没动，没有备份、没有临时目录`, () => {
      const name = `guard-${effect.replace(/_/g, '-')}`;   // 技能名只许 kebab-case
      writeSkillAtomic(tmp, name, skillWith(name, [effect]));
      const before = readFileSync(mdOf(name), 'utf-8');

      expect(() => writeSkillAtomic(tmp, name, skillWith(name, []), { overwrite: true, keepHistory: true })).toThrow(SkillEffectsDroppedError);

      expect(readFileSync(mdOf(name), 'utf-8')).toBe(before);
      expect(existsSync(join(tmp, '.history', name))).toBe(false);
      expect(tmpDirs(name)).toEqual([]);
    });
  }

  it('一次丢了几行：错误码固定，错误里逐个点名这几行', () => {
    const name = 'guard-many';
    writeSkillAtomic(tmp, name, skillWith(name, EFFECTS));
    let caught: any;
    try { writeSkillAtomic(tmp, name, payload(name), { overwrite: true }); } catch (err) { caught = err; }

    expect(caught).toBeInstanceOf(SkillEffectsDroppedError);
    expect(caught.code).toBe('SKILL_EFFECTS_DROPPED');
    expect(caught.dropped).toEqual(EFFECTS);
    for (const effect of EFFECTS) expect(caught.message).toContain(effect);
  });

  it('声明原样保留 → 照常覆盖，旧版进 .history', () => {
    const name = 'guard-kept';
    writeSkillAtomic(tmp, name, skillWith(name, ['accepts_code', 'sandboxed']));
    const dir = writeSkillAtomic(tmp, name, { ...skillWith(name, ['accepts_code', 'sandboxed']), promptContent: '# 第二版' }, { overwrite: true });
    expect(readFileSync(join(dir, 'SKILL.md'), 'utf-8')).toContain('# 第二版');
    expect(existsSync(join(tmp, '.history', name))).toBe(true);
  });

  it('写成 false 等于丢掉 → 同样被拒；原来没有、这次新加的声明不算丢', () => {
    const name = 'guard-false';
    writeSkillAtomic(tmp, name, skillWith(name, ['brings_external_content']));
    const turnedOff = { ...skillWith(name, []), frontmatter: { ...skillWith(name, []).frontmatter, brings_external_content: false, accepts_code: true, sandboxed: true } };
    expect(() => writeSkillAtomic(tmp, name, turnedOff, { overwrite: true })).toThrow(SkillEffectsDroppedError);

    const fresh = 'guard-added';
    writeSkillAtomic(tmp, fresh, payload(fresh));
    expect(() => writeSkillAtomic(tmp, fresh, skillWith(fresh, EFFECTS), { overwrite: true })).not.toThrow();
  });

  it('allowEffectDrop: true（明确允许）→ 放行', () => {
    const name = 'guard-allowed';
    writeSkillAtomic(tmp, name, skillWith(name, EFFECTS));
    const dir = writeSkillAtomic(tmp, name, payload(name), { overwrite: true, allowEffectDrop: true });
    expect(readFileSync(join(dir, 'SKILL.md'), 'utf-8')).not.toContain('brings_external_content');
  });

  it('新建技能（目标还不存在）不受影响；不覆盖时还是原来的 SkillExistsError', () => {
    expect(() => writeSkillAtomic(tmp, 'guard-fresh', payload('guard-fresh'))).not.toThrow();
    expect(() => writeSkillAtomic(tmp, 'guard-fresh', skillWith('guard-fresh', []), { overwrite: false })).toThrow(SkillExistsError);
  });

  it('旧清单读不出来（没有 frontmatter / YAML 是坏的）→ 无从比较，不拦——别把修好一份坏清单的路也堵死', () => {
    const plain = 'guard-unreadable';
    mkdirSync(join(tmp, plain));
    writeFileSync(join(mdOf(plain)), '这不是一份清单，只是几行字', 'utf-8');
    expect(readFileSync(join(writeSkillAtomic(tmp, plain, payload(plain), { overwrite: true }), 'SKILL.md'), 'utf-8')).toContain('测试技能');

    const broken = 'guard-broken-yaml';
    mkdirSync(join(tmp, broken));
    writeFileSync(join(mdOf(broken)), '---\nname: [没闭合的括号\n  bad: : :\n---\n\n正文', 'utf-8');
    expect(readFileSync(join(writeSkillAtomic(tmp, broken, payload(broken), { overwrite: true }), 'SKILL.md'), 'utf-8')).toContain('测试技能');
  });

  it('纯函数：哪些算声明过、哪些算丢掉', () => {
    expect(declaredEffects({ accepts_code: true, sandboxed: false, brings_external_content: 'yes' })).toEqual(['accepts_code']);
    expect(declaredEffects(undefined)).toEqual([]);
    expect(droppedEffectDeclarations({ accepts_code: true, sandboxed: true }, { sandboxed: true, brings_external_content: true })).toEqual(['accepts_code']);
    expect(droppedEffectDeclarations({ accepts_code: true }, undefined)).toEqual(['accepts_code']);
    expect(droppedEffectDeclarations({}, { accepts_code: false })).toEqual([]);
  });
});
