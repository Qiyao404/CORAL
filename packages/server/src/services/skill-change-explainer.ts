import { existsSync, readFileSync, statSync } from 'fs';
import { join, resolve, sep } from 'path';
import matter from 'gray-matter';
import { parseSkillMd } from '../skill-runtime/skill-resolver.js';
import { validateSkillName } from '../skill-runtime/skill-writer.js';
import type { ParsedSkillManifest } from '../types/index.js';
import { listHistory } from './skill-history-service.js';

/**
 * 技能修订提议的"改动说明"（2026-12-21）：用户点采纳之前，平台先把能算出来的事实算出来。
 *
 * 背景：一次"平台推荐、用户接受"的技能修订，用户事后说不清改了什么、会有什么影响。而模型在运行时只看得到
 * 清单开头的简介与参数表（外加三行安全声明）——正文读不到。所以"改了什么"要按"模型看不看得到"分开说。
 *
 * 这里只产出事实：新旧清单逐项对比、清单与脚本对不对得上、采纳之后怎么回滚。
 * "为什么改"是模型写给用户的理由，不在这里生成，界面上标明"模型的说法，未经核实"。
 * 全部是只读计算：不落盘、不调模型。
 */

/** 模型在运行时看得到的简介长度上限（与 tools/skill-tool.ts 的裁剪长度一致——两边要一起改） */
export const MAX_DESCRIPTION_CHARS = 1024;

/** 清单里决定审批与来源标记的三行声明：清单字段名 → 解析后的字段名 */
const EFFECTS: ReadonlyArray<readonly [field: string, key: 'acceptsCode' | 'sandboxed' | 'bringsExternalContent']> = [
  ['accepts_code', 'acceptsCode'],
  ['sandboxed', 'sandboxed'],
  ['brings_external_content', 'bringsExternalContent'],
];

export type NoticeCode =
  | 'NEW_SKILL'
  | 'DRAFT_INVALID'
  | 'MODEL_VISIBLE_CHANGED'
  | 'MODEL_VISIBLE_UNCHANGED'
  | 'BODY_IS_THE_INSTRUCTION'
  | 'PARAM_ADDED'
  | 'PARAM_REMOVED'
  | 'PARAM_NOT_READ_BY_SCRIPT'
  | 'EFFECT_ADDED'
  | 'EFFECT_REMOVED'
  | 'DESCRIPTION_TOO_LONG'
  | 'SCRIPT_ENTRY_CHANGED'
  | 'SCRIPT_MISSING'
  | 'VERSION_UNCHANGED';

/** 一条说明。文字由界面按中英文字典渲染（code + params），平台不拼界面文案 */
export interface ExplainNotice {
  code: NoticeCode;
  level: 'info' | 'warn';
  params?: Record<string, string>;
}

export interface SkillManifestSnapshot {
  version: string;
  description: string;
  inputSchema: Record<string, any>;
}

export interface SkillChangeExplanation {
  kind: 'skill_revision' | 'skill_new';
  skillName: string;
  /** 模型看得到的部分有没有变：简介 / 参数表 / 安全声明；说明型技能的正文也算（正文就是它给模型的指令） */
  modelVisible: boolean;
  parts: { description: boolean; inputSchema: boolean; effects: boolean; body: boolean; version: boolean };
  before: SkillManifestSnapshot | null;
  after: SkillManifestSnapshot & { executionMode: string };
  /** 整份清单的行数变化 */
  lines: { added: number; removed: number };
  notices: ExplainNotice[];
  /** 采纳时旧版自动留底；这里数的是现在已有的留底数量 */
  rollback: { historyVersions: number };
}

export type ExplainResult = { ok: true; explanation: SkillChangeExplanation } | { ok: false; message: string };

/** 对象的键排序后再序列化：同一份参数表，键的顺序不同不算"变了" */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value as object).sort().map(k => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

const sameText = (a: string | undefined, b: string | undefined) => String(a ?? '').replace(/\r\n/g, '\n').trim() === String(b ?? '').replace(/\r\n/g, '\n').trim();

/** 整份清单的行数变化（最长公共子序列；太长就不细算，按总行数报） */
function countLineChanges(before: string, after: string): { added: number; removed: number } {
  const x = before.replace(/\r\n/g, '\n').split('\n');
  const y = after.replace(/\r\n/g, '\n').split('\n');
  if (x.length * y.length > 400_000) return { added: y.length, removed: x.length };
  let prev = new Array<number>(y.length + 1).fill(0);
  for (let i = 1; i <= x.length; i++) {
    const cur = [0];
    for (let j = 1; j <= y.length; j++) {
      cur[j] = x[i - 1] === y[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], cur[j - 1]);
    }
    prev = cur;
  }
  return { added: y.length - prev[y.length], removed: x.length - prev[y.length] };
}

/**
 * 脚本里有没有读某个入参。只认字面写法：
 *   JS：input.x / input?.x / input['x'] / const { x, … } = input
 *   Python：input['x'] / input.get('x')
 * 认不出来不等于没读（写法可能不同）——所以界面上的话说的是"没找到读取它的代码"。
 */
function scriptReadsParam(script: string, key: string, isPython: boolean): boolean {
  const k = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = isPython
    ? new RegExp(`input\\s*(?:\\[\\s*['"]${k}['"]\\s*\\]|\\.get\\(\\s*['"]${k}['"])`)
    : new RegExp(`\\binput\\s*\\??\\.\\s*${k}\\b|\\binput\\s*\\[\\s*['"\`]${k}['"\`]\\s*\\]|\\{[^}]*\\b${k}\\b[^}]*\\}\\s*=\\s*\\binput\\b`);
  return pattern.test(script);
}

const snapshot = (m: ParsedSkillManifest): SkillManifestSnapshot => ({ version: m.version, description: m.description, inputSchema: m.inputSchema ?? {} });

/** 算一份技能提议（技能修订 / 新技能草案）的改动说明。只读 */
export function explainSkillChange(
  proposal: { kind: string; skillName?: string; content: unknown },
  skillsDir: string,
): ExplainResult {
  const skillName = String(proposal.skillName ?? '');
  try {
    validateSkillName(skillName);
  } catch {
    return { ok: false, message: `技能名非法: ${skillName}` };
  }
  const skillDir = join(skillsDir, skillName);
  const draft = String(proposal.content ?? '');
  const currentPath = join(skillDir, 'SKILL.md');
  const currentText = existsSync(currentPath) ? readFileSync(currentPath, 'utf-8') : null;
  const isNew = proposal.kind === 'skill_new' || currentText === null;
  const kind = isNew ? 'skill_new' : 'skill_revision';

  let historyVersions = 0;
  try {
    historyVersions = listHistory(skillsDir, skillName).versions.length;
  } catch { /* 没有历史就当 0 */ }

  const after = parseSkillMd(skillDir, draft);
  const before = isNew || currentText === null ? null : parseSkillMd(skillDir);
  const lines = countLineChanges(currentText ?? '', draft);

  if (!after) {
    return {
      ok: true,
      explanation: {
        kind, skillName, modelVisible: true,
        parts: { description: true, inputSchema: true, effects: true, body: true, version: true },
        before: before ? snapshot(before) : null,
        after: { version: '', description: '', inputSchema: {}, executionMode: '' },
        lines,
        notices: [{ code: 'DRAFT_INVALID', level: 'warn' }],
        rollback: { historyVersions },
      },
    };
  }

  const notices: ExplainNotice[] = [];
  const bodyBefore = currentText === null ? '' : matter(currentText).content.trim();
  const bodyAfter = after.promptContent.trim();
  const parts = {
    description: before ? !sameText(before.description, after.description) : true,
    inputSchema: before ? canonical(before.inputSchema) !== canonical(after.inputSchema) : true,
    effects: before ? EFFECTS.some(([, key]) => Boolean(before[key]) !== Boolean(after[key])) : EFFECTS.some(([, key]) => Boolean(after[key])),
    body: before ? bodyBefore !== bodyAfter : bodyAfter !== '',
    version: before ? before.version !== after.version : true,
  };
  // 说明型技能（llm_only / hybrid）：正文会作为指令发给模型——改了正文，就是改了模型照着做的步骤
  const bodyIsInstruction = after.executionMode !== 'script';
  const modelVisible = isNew || parts.description || parts.inputSchema || parts.effects || (parts.body && bodyIsInstruction);

  // ③ 影响
  if (isNew) notices.push({ code: 'NEW_SKILL', level: 'info' });
  notices.push({ code: modelVisible ? 'MODEL_VISIBLE_CHANGED' : 'MODEL_VISIBLE_UNCHANGED', level: 'info' });
  if (!isNew && parts.body && bodyIsInstruction) notices.push({ code: 'BODY_IS_THE_INSTRUCTION', level: 'info' });

  // ④ 检查
  const beforeParams = Object.keys(before?.inputSchema?.properties ?? {});
  const afterParams = Object.keys(after.inputSchema?.properties ?? {});
  for (const param of afterParams.filter(p => !beforeParams.includes(p))) notices.push({ code: 'PARAM_ADDED', level: 'info', params: { param } });
  for (const param of beforeParams.filter(p => !afterParams.includes(p))) notices.push({ code: 'PARAM_REMOVED', level: 'info', params: { param } });
  if (after.description.length > MAX_DESCRIPTION_CHARS) {
    notices.push({ code: 'DESCRIPTION_TOO_LONG', level: 'warn', params: { length: String(after.description.length), limit: String(MAX_DESCRIPTION_CHARS) } });
  }
  for (const [field, key] of EFFECTS) {
    const was = Boolean(before?.[key]);
    const now = Boolean(after[key]);
    if (now && !was) notices.push({ code: 'EFFECT_ADDED', level: 'info', params: { effect: field } });
    if (was && !now) notices.push({ code: 'EFFECT_REMOVED', level: 'warn', params: { effect: field } });
  }
  if (after.executionMode === 'script') {
    const entry = after.scriptEntry ?? '';
    notices.push(...scriptNotices(after, before, skillDir, entry, afterParams));
  } else if (before && before.executionMode !== after.executionMode) {
    notices.push({ code: 'SCRIPT_ENTRY_CHANGED', level: 'info', params: { script: after.scriptEntry ?? '' } });
  }
  if (!isNew && !parts.version && (parts.description || parts.inputSchema || parts.body)) {
    notices.push({ code: 'VERSION_UNCHANGED', level: 'info', params: { version: after.version } });
  }

  return {
    ok: true,
    explanation: {
      kind, skillName, modelVisible, parts,
      before: before ? snapshot(before) : null,
      after: { ...snapshot(after), executionMode: after.executionMode },
      lines,
      notices,
      rollback: { historyVersions },
    },
  };
}

/** 说明型技能的脚本入口这一项：入口指向的文件在不在、与修订前是不是同一个、清单里的参数脚本读不读 */
function scriptNotices(after: ParsedSkillManifest, before: ParsedSkillManifest | null, skillDir: string, entry: string, params: string[]): ExplainNotice[] {
  // 入口写在草案的清单里（模型生成的）：只认技能目录里面的文件，不许指到目录外面去
  const scriptPath = resolve(skillDir, entry);
  const inside = entry !== '' && (scriptPath === skillDir || scriptPath.startsWith(skillDir + sep));
  const script = inside && existsSync(scriptPath) && statSync(scriptPath).isFile() ? readText(scriptPath) : undefined;
  if (script === undefined) return [{ code: 'SCRIPT_MISSING', level: 'warn', params: { script: entry } }];
  const notices: ExplainNotice[] = [];
  if (before && (before.executionMode !== after.executionMode || before.scriptEntry !== after.scriptEntry)) {
    notices.push({ code: 'SCRIPT_ENTRY_CHANGED', level: 'info', params: { script: entry } });
  }
  const isPython = /\.py$/i.test(entry);
  for (const param of params) {
    if (!scriptReadsParam(script, param, isPython)) notices.push({ code: 'PARAM_NOT_READ_BY_SCRIPT', level: 'warn', params: { param, script: entry } });
  }
  return notices;
}

function readText(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf-8');
  } catch {
    return undefined;
  }
}
