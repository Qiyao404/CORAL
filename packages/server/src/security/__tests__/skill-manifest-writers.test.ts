import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, existsSync } from 'fs';
import { join, relative, sep } from 'path';
import { fileURLToPath } from 'node:url';

/**
 * 技能清单写入点清单：所有"会写文件、又碰得到技能目录"的模块，逐个登记它靠什么保证效果声明不被弄丢。
 *
 * 为什么要这张表（2026-12-20）：清单里的效果声明（接收模型代码 / 沙箱 / 带回外部内容）决定模型代码要不要
 * 人工审批、外部内容带不带来源标记。修订守卫最初只加在落盘函数里，结果漏了两条自己直接写文件的路——
 * 采纳修订提议、版本回滚。多一条没人知道的写入点，就多一条绕路。所以写入点必须是有限的、登记过的；
 * 新加一个，先想清楚它怎么比对效果声明，再来登记。
 *
 * 由这个文件守着：
 *  · 会写文件、又提到技能目录或 SKILL.md 的模块不在表里 → 红；
 *  · 表里的模块已经不存在、或者已经不写文件 / 不碰技能目录 → 红（过期条目要删）；
 *  · 每条登记都写清"靠什么把守"。
 * 扫描看不到的（如实）：经 npm 依赖 / 外部进程去改技能目录的代码。
 */

const REPO_ROOT = fileURLToPath(new URL('../../../../../', import.meta.url));
const SRC = join(REPO_ROOT, 'packages', 'server', 'src');

/** 会写文件的动作（含删除 / 挪动） */
const WRITE_OP = /writeFileSync|renameSync|cpSync|copyFileSync|createWriteStream|appendFileSync|rmSync|unlinkSync|moveToTrash|writeSkillAtomic/;
/** 碰得到技能目录的迹象 */
const SKILL_DIR = /skillsDir|skillDirPath|skillDir\b|SKILL\.md|skills\//;

/** 登记表：模块 → 它怎么替换一份已有的技能清单、靠什么保证效果声明不丢 */
const GUARDED_BY_WRITER = '经落盘函数 writeSkillAtomic：覆盖前比对效果声明，丢了就不落盘';
export const SKILL_MANIFEST_WRITERS: Readonly<Record<string, string>> = {
  'packages/server/src/skill-runtime/skill-writer.ts': '落盘函数本身：覆盖已有的技能前比对效果声明（skill-effects.ts），丢了就抛错、什么都不写',
  'packages/server/src/skill-runtime/skill-importer.ts': '导入覆盖：换入目录前比对效果声明，丢了该技能导入失败',
  'packages/server/src/services/evolution-service.ts': '采纳技能修订提议：写盘前比对效果声明，丢了不落地、提议留在待裁决里',
  'packages/server/src/services/skill-history-service.ts': '版本回滚：备份之前比对效果声明，丢了不回滚',
  'packages/server/src/api/skill.routes.ts': `编辑 ${GUARDED_BY_WRITER}；回滚走 skill-history-service`,
  'packages/server/src/services/skill-builder-service.ts': `生成器的提交 ${GUARDED_BY_WRITER}`,
  'packages/server/src/services/habit-service.ts': `习惯晋升 ${GUARDED_BY_WRITER}`,
  'packages/server/src/api/ops.routes.ts': `习惯晋升的接口 ${GUARDED_BY_WRITER}`,
  'packages/server/src/services/config-gc-service.ts': '配置自清理：只把坏掉的技能目录挪进回收站——是删除，不是替换清单',
  'packages/server/src/cli/doctor.ts': '自检命令：只建数据目录，不写技能',
};

function sourceFiles(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) { if (entry.name !== '__tests__') sourceFiles(full, out); }
    else if (/\.ts$/.test(entry.name) && !/\.d\.ts$/.test(entry.name)) out.push(full);
  }
  return out;
}
const rel = (f: string) => relative(REPO_ROOT, f).split(sep).join('/');
/** 去掉注释再扫：注释里提到"写文件"不算数 */
const stripComments = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/^\s*\/\/.*$/gm, ' ');

describe('技能清单写入点：会写文件、又碰得到技能目录的模块都登记了', () => {
  const code = new Map(sourceFiles(SRC).map(f => [rel(f), stripComments(readFileSync(f, 'utf8'))]));
  const writers = [...code.entries()].filter(([, text]) => WRITE_OP.test(text) && SKILL_DIR.test(text)).map(([f]) => f).sort();
  const registered = Object.keys(SKILL_MANIFEST_WRITERS).sort();

  it('前提：扫描范围里有源码，也确实找得到这类模块（下面的检查不是空转）', () => {
    expect(code.size).toBeGreaterThan(100);
    expect(writers.length).toBeGreaterThanOrEqual(8);
  });

  it('会写文件、又碰得到技能目录的模块都在表里（新写入点先想清楚怎么比对效果声明，再来登记）', () => {
    const known = new Set(registered);
    const unregistered = writers.filter(f => !known.has(f));
    // 失败时按登记表的格式打出来，照着填"靠什么把守"即可
    expect(unregistered.map(f => `  '${f}': '…',`)).toEqual([]);
  });

  it('表里没有过期条目（模块还在、确实还会写文件并碰技能目录）', () => {
    const writerSet = new Set(writers);
    expect(registered.filter(f => !writerSet.has(f))).toEqual([]);
  });

  it('每条登记都写清了"靠什么把守"', () => {
    const thin = registered.filter(f => {
      const how = SKILL_MANIFEST_WRITERS[f];
      return !how?.trim() || how.trim().length < 12;
    });
    expect(thin).toEqual([]);
  });

  it('前提：登记表里的判断认得"写文件 + 碰技能目录"这种写法（拿几段样例试一下，免得正则写错了还一直绿）', () => {
    const yes = [
      "writeFileSync(join(skillsDir, name, 'SKILL.md'), text)",
      "renameSync(tmp, targetDir); const dir = this.deps.skillsDir;",
      "await writer.write(skillsDir, skillName, payload, { overwrite: true }) /* writeSkillAtomic */",
    ];
    const no = [
      "const text = readFileSync(join(skillsDir, name, 'SKILL.md'), 'utf-8')",
      "writeFileSync(join(dataDir, 'state.json'), text)",
      "console.log('skills/ 目录下的 SKILL.md')",
    ];
    for (const s of yes) expect(WRITE_OP.test(s) && SKILL_DIR.test(s), s).toBe(true);
    for (const s of no) expect(WRITE_OP.test(s) && SKILL_DIR.test(s), s).toBe(false);
  });
});
