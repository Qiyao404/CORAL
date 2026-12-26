import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from 'fs';
import { join, dirname } from 'path';

/**
 * 技能采纳记录（2026-12-25）：采纳一份技能提议时，把"为什么采纳"和"采纳后的是哪一版"绑在一起。
 *
 * 存在数据目录的 evolution/adoptions.json，和提议库分开：提议库有 60 条上限、已裁决的会被淘汰，
 * 理由要留得比提议久。不写进技能目录——自进化在技能目录下只写 Markdown（evolution-invariants 的不变量①），
 * 记录靠技能名 + 版本号 + 清单哈希 + 旧版备份文件名指向技能里的那一版。
 */

export interface SkillAdoptionRecord {
  skillName: string;
  kind: 'skill_revision' | 'skill_new';
  proposalId: string;
  runId: string;
  decidedAt: string;
  /** 用户填的采纳理由（可留空） */
  reason: string;
  /** 采纳后这一版的版本号与清单 / 目录哈希 */
  version: string;
  contentHash: string;
  /** 修订前的版本号（新技能为 null） */
  previousVersion: string | null;
  /** 修订前的旧清单备份文件名，在技能的 .history/ 里（新技能为 null） */
  backupFile: string | null;
}

/** 最多留这么多条；满了淘汰最旧的 */
const MAX_ADOPTIONS = 300;

const adoptionsPath = (dataDir: string): string => join(dataDir, 'evolution', 'adoptions.json');

function isAdoptionRecord(v: unknown): v is SkillAdoptionRecord {
  if (!v || typeof v !== 'object') return false;
  const r = v as Record<string, unknown>;
  return typeof r.skillName === 'string'
    && (r.kind === 'skill_revision' || r.kind === 'skill_new')
    && typeof r.decidedAt === 'string' && typeof r.version === 'string' && typeof r.reason === 'string';
}

/** 磁盘上的顺序：按裁决时间从旧到新（淘汰时从头砍） */
const byOldestFirst = (a: SkillAdoptionRecord, b: SkillAdoptionRecord) => a.decidedAt.localeCompare(b.decidedAt);

/** 列出采纳记录（新的在前）；只看某个技能时给 skillName。文件不在 / 坏了 → 空数组 */
export function listAdoptions(dataDir: string, skillName?: string): SkillAdoptionRecord[] {
  const p = adoptionsPath(dataDir);
  let raw: unknown = [];
  try {
    if (existsSync(p)) raw = JSON.parse(readFileSync(p, 'utf-8'));
  } catch { raw = []; }
  return (Array.isArray(raw) ? raw : [])
    .filter(isAdoptionRecord)
    .filter(r => skillName === undefined || r.skillName === skillName)
    .sort((a, b) => byOldestFirst(b, a));
}

/** 追加一条采纳记录（原子写：先写临时文件再换名，崩溃时不会留下截断的 JSON） */
export function appendAdoption(dataDir: string, record: SkillAdoptionRecord): void {
  const p = adoptionsPath(dataDir);
  mkdirSync(dirname(p), { recursive: true });
  const next = [...listAdoptions(dataDir), record].sort(byOldestFirst).slice(-MAX_ADOPTIONS);
  writeFileSync(p + '.tmp', JSON.stringify(next, null, 2), 'utf-8');
  renameSync(p + '.tmp', p);
}
