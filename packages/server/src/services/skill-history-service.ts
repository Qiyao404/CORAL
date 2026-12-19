import { existsSync, readFileSync, readdirSync, copyFileSync, writeFileSync, mkdirSync, renameSync, unlinkSync, statSync } from 'fs';
import { join, resolve, basename } from 'path';
import { unifiedDiff } from '../tools/diff.js';
import { droppedEffectDeclarations, readSkillFrontmatter, effectsDroppedMessage, type EffectDeclaration } from '../skill-runtime/skill-effects.js';

/**
 * 技能版本历史与回滚 — 演化提议"接受"之后的安全网：
 *  · listHistory：合并列出两处历史版本 + 与当前 SKILL.md 的 unified diff
 *    （用户接受修订前能看"改了什么"，接受后随时能看"当时改了什么"）
 *  · rollback：恢复指定历史版本；当前版本先备份进 `.history/`（回滚本身可回滚）
 * 历史来源（两处）：
 *  · evolution：技能目录内 `<技能>/.history/<文件>.md` — 演化管线接受时的自动备份、
 *    手动回滚时的当前版备份、技能包 --overwrite 替换备份
 *  · edit：集中式 `skills/.history/<技能>/<时间戳>/SKILL.md` — 用户手动编辑保存（writeSkillAtomic
 *    keepHistory）前的备份；对外的 file 标识为 `edit/<时间戳目录名>`
 */

export interface SkillVersion {
  file: string;          // .history 内的文件名；集中式手动编辑备份为 edit/<时间戳目录名>
  mtime: string;
  content: string;
  /** 与当前 SKILL.md 的 unified diff（- 旧 + 新） */
  diff: string;
  /** 备份来源：edit = 手动编辑保存前的集中式备份；evolution = 采纳提议 / 回滚 / 替换时的技能目录内备份 */
  origin: 'edit' | 'evolution';
}

const MAX_VERSIONS = 30;
/**
 * 集中式手动编辑备份的 file 标识：`edit/<时间戳>`。
 * 时间戳来自 ISO 字符串把 `:`/`.` 换成 `-`，只允许数字、连字符、T、Z（防路径穿越）。
 */
const EDIT_FILE_REGEX = /^edit\/([0-9TZ-]+)$/;

function isEditFileId(file: string): boolean {
  return EDIT_FILE_REGEX.test(file);
}

export function listHistory(skillsDir: string, skillName: string): { versions: SkillVersion[]; current: string } {
  const skillDir = resolve(skillsDir, skillName);
  const currentPath = join(skillDir, 'SKILL.md');
  const current = existsSync(currentPath) ? readFileSync(currentPath, 'utf-8') : '';
  const histDir = join(skillDir, '.history');
  // 先收集 file/mtimeMs/origin/绝对路径，按时间排序截断后再读内容算 diff（避免给被截掉的版本白算 diff）
  const entries: { file: string; mtimeMs: number; origin: SkillVersion['origin']; absPath: string }[] = [];

  // 来源 1：技能目录内 .history/*.md（演化备份）
  if (existsSync(histDir)) {
    for (const f of readdirSync(histDir)) {
      if (!f.endsWith('.md')) continue;
      try {
        entries.push({
          file: f,
          mtimeMs: statSync(join(histDir, f)).mtimeMs,
          origin: 'evolution',
          absPath: join(histDir, f),
        });
      } catch { /* 并发删除/权限问题 → 跳过该版本，不影响其余 */ }
    }
  }

  // 来源 2：集中式 skills/.history/<技能>/<时间戳>/SKILL.md（手动编辑保存前备份）
  const centralDir = join(skillsDir, '.history', skillName);
  if (existsSync(centralDir)) {
    for (const ts of readdirSync(centralDir)) {
      if (!isEditFileId(`edit/${ts}`)) continue;
      const absPath = join(centralDir, ts, 'SKILL.md');
      try {
        if (!statSync(absPath).isFile()) continue;
        entries.push({
          file: `edit/${ts}`,
          mtimeMs: statSync(absPath).mtimeMs,
          origin: 'edit',
          absPath,
        });
      } catch { /* 目录被并发删除等 → 跳过 */ }
    }
  }

  const versions: SkillVersion[] = entries
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, MAX_VERSIONS)
    .flatMap(e => {
      try {
        const content = readFileSync(e.absPath, 'utf-8');
        const diff = unifiedDiff(content, current, `SKILL.md (${e.file} → current)`, 3);
        return [{
          file: e.file,
          mtime: new Date(e.mtimeMs).toISOString(),
          content,
          diff: diff || '(与当前版本无差异)',
          origin: e.origin,
        }];
      } catch { return []; }
    });
  return { versions, current };
}

export type RollbackResult =
  | { ok: true; restoredFrom: string; backedUpAs: string }
  | { ok: false; error: string }
  // 要恢复的旧版本里没有当前版本的效果声明（dropped = 丢了哪几行）；见 skill-effects.ts
  | { ok: false; error: string; dropped: EffectDeclaration[] };

export function rollback(
  skillsDir: string,
  skillName: string,
  historyFile: string,
  opts: { allowEffectDrop?: boolean } = {},
): RollbackResult {
  const skillDir = resolve(skillsDir, skillName);
  const currentPath = join(skillDir, 'SKILL.md');
  const histDir = join(skillDir, '.history');
  // edit/<时间戳> → 集中式手动编辑备份 skills/.history/<技能>/<时间戳>/SKILL.md
  // 其余 → 只允许 .history 内的 .md 文件（防路径穿越）
  const editMatch = EDIT_FILE_REGEX.exec(historyFile);
  let src: string;
  let restoredFrom: string;
  if (editMatch) {
    src = join(skillsDir, '.history', skillName, editMatch[1], 'SKILL.md');
    restoredFrom = historyFile;
  } else {
    src = join(histDir, basename(historyFile));
    restoredFrom = basename(historyFile);
    if (!restoredFrom.endsWith('.md')) {
      return { ok: false, error: `历史版本不存在: ${historyFile}` };
    }
  }
  if (!existsSync(src)) {
    return { ok: false, error: `历史版本不存在: ${historyFile}` };
  }
  const restoring = readFileSync(src, 'utf-8');
  // 回滚是用旧清单整份替换当前清单——旧版本里没有的效果声明，回滚后就没了。这些声明决定模型代码
  // 要不要人工审批、外部内容带不带来源标记（见 skill-effects.ts），所以不许被旧版本悄悄带掉。
  // 放在备份之前：被拒时当前文件、历史目录都不动
  const dropped = droppedEffectDeclarations(readSkillFrontmatter(currentPath), readSkillFrontmatter(src));
  if (dropped.length > 0 && !opts.allowEffectDrop) {
    return { ok: false, error: effectsDroppedMessage(skillName, dropped), dropped };
  }
  // 当前版本先备份（回滚可回滚）
  let backedUpAs = '';
  mkdirSync(histDir, { recursive: true });
  if (existsSync(currentPath)) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    backedUpAs = `pre-rollback-${stamp}-${Date.now().toString(36).slice(-4)}.md`;
    copyFileSync(currentPath, join(histDir, backedUpAs));
  }
  writeFileSync(currentPath, restoring, 'utf-8');
  return { ok: true, restoredFrom, backedUpAs };
}
