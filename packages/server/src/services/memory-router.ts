import { existsSync, readFileSync, writeFileSync, mkdirSync, copyFileSync, unlinkSync, readdirSync, renameSync } from 'fs';
import { join, resolve, basename } from 'path';
import type { MemoryService, MemorySource } from './memory-service.js';
import { rewriteCoverage, vanishedLines } from './memory-service.js';

/**
 * 记忆自动归档（平台自治，目标：记忆库长期保持少量主题文件而非碎片增殖）：
 *
 *  · routeNewMemory：memory_write 新建文件前，LLM 对照现有文件的名称+预览判断
 *    这条内容属于哪个既有主题（并入）还是真正的新主题（新建）——模型给的文件名
 *    只是"建议"，归档决定权在平台
 *  · appendToMemory：并入 = 原文一字不动 + 追加带日期与来源标记的小节
 *  · autoConsolidate：文件数超过上限（默认 10）时自动整理——LLM 只做分组决策，
 *    组内合并沿用全保留纪律（一条事实不丢，仅按主题重组），原文件备份 .history/
 *  · mergeInto：全保留合并核心（API 的手动合并与自动整理共用）
 *
 * 兜底：LLM 不可用（演示模式/调用失败/输出异常）一律回落"按原名新建"——自治永不阻塞写入。
 */

export interface LlmChat {
  chat(req: { messages: Array<{ role: 'user'; content: string }>; jsonMode?: boolean; maxTokens?: number }): Promise<{ content: string }>;
  isDemoMode?(): boolean;
}

export interface RouteDecision {
  action: 'create' | 'append' | 'reject';
  target: string;
  reason?: string;
}

const PREVIEW_CHARS = 110;

function filePreviews(svc: MemoryService): string {
  return svc.list()
    .map(f => {
      const c = (svc.read(f.name)?.content ?? '').replace(/\s+/g, ' ').trim();
      return `- ${f.name}: ${c.slice(0, PREVIEW_CHARS)}`;
    })
    .join('\n');
}

/** 新记忆归档决策：并入既有主题文件（优先）、新建，或按准入标准拒绝 */
export async function routeNewMemory(
  svc: MemoryService,
  llm: LlmChat | undefined,
  proposedName: string,
  content: string,
  opts: { userInstructed?: boolean } = {},
): Promise<RouteDecision> {
  const fallback: RouteDecision = { action: 'create', target: proposedName };
  // 指令性输入（用户明确说"记住"）跳过准入门槛——路由只管模型自发记忆
  if (opts.userInstructed) return fallback;
  try {
    if (!llm || llm.isDemoMode?.()) return fallback;
    const files = svc.list();
    if (files.length === 0) return fallback;
    const prompt =
      `A new long-term memory note needs filing into the memory library.\n\n` +
      `Existing memory files (name + content preview):\n${filePreviews(svc)}\n\n` +
      `New note (the agent proposed filename "${proposedName}"):\n${content.slice(0, 900)}\n\n` +
      `Decide: APPEND into the thematically matching existing file (strongly preferred when related at all — ` +
      `the library should stay small), or CREATE a new file (only for a genuinely new topic nothing covers). ` +
      `ADMISSION RULES — REJECT the note if it is: (a) reconstructable from the environment (workspace file ` +
      `listings, skill inventories, config snapshots — tools like fs_list can rebuild these anytime), (b) a recap ` +
      `of what a conversation discussed (past conversations are already full-text searchable), or (c) volatile state. ` +
      `ACCEPT: user preferences, corrections, conventions, problem→solution lessons. ` +
      `Reply JSON only: {"action":"append"|"create"|"reject","target":"<exact existing filename, or a new kebab-case .md name>","reason":"<one short sentence>"}`;
    const res = await llm.chat({ messages: [{ role: 'user', content: prompt }], jsonMode: true, maxTokens: 16384 });
    const parsed = safeJson(res.content);
    // reject 优先判定（在 target 校验之前——reject 的 target 可为空或占位符）
    if (parsed?.action === 'reject' && typeof parsed.reason === 'string') {
      return { action: 'reject', target: '', reason: parsed.reason.slice(0, 300) };
    }
    if (!parsed || typeof parsed.target !== 'string' || !parsed.target.trim()) return fallback;
    const target = svc.sanitizeName(parsed.target) ?? proposedName;
    if (parsed.action === 'append' && svc.exists(target)) {
      return { action: 'append', target, reason: parsed.reason };
    }
    return { action: 'create', target, reason: parsed.reason };
  } catch {
    return fallback;
  }
}

/** 并入：原文不动 + 追加带日期与来源的小节（opts.source=external 时文件标"外部"并降为未审） */
export function appendToMemory(svc: MemoryService, target: string, content: string, sourceName: string, opts: { source?: MemorySource } = {}): { bytes: number } {
  const existing = svc.read(target);
  const stamp = new Date().toISOString().slice(0, 10);
  const merged = (existing?.content ?? '').trimEnd()
    + `\n\n## ${stamp} · 归档自 ${sourceName}\n${content.trim()}`;
  const w = svc.write(target, merged, opts.source ? { source: opts.source } : {});
  return { bytes: w.bytes };
}

/** 合并提示（手动合并与自动整理共用同一份——两处各写各的迟早漂移） */
export function buildMergePrompt(contents: Array<{ name: string; content: string }>): string {
  return (
    `Merge the following memory note files into ONE well-organized Markdown document.\n` +
    `STRICT RULES: preserve EVERY fact, preference, date, name, and lesson — nothing may be dropped or summarized away; ` +
    `merge exact duplicates only; organize with clear topic headings (## level); keep each item's original language ` +
    `(Chinese stays Chinese, English stays English); keep source annotations like dates if present. ` +
    `Output ONLY the merged Markdown, no commentary.\n\n` +
    contents.map(c => `===== FILE: ${c.name} =====\n${c.content}`).join('\n\n')
  );
}

/** 长度兜底：合并体不到原文的这个比例 = 疑似丢内容 */
export const MERGE_MIN_RATIO = 0.3;
/** 预演报告里最多列多少条消失的行 */
export const MERGE_VANISHED_LISTED = 20;

export interface MergePreview {
  sourceChars: number;
  mergedChars: number;
  /** 长度兜底过了没有（合并体 ≥ 原文 × 30%） */
  lengthOk: boolean;
  /** 覆盖检查：原文的事实行有多少在合并体里保留 / 整个消失 */
  coverage: { total: number; kept: number; vanished: number; recall: number };
  /** 在合并体里整个消失的原文行（最多列 MERGE_VANISHED_LISTED 条） */
  vanished: string[];
  /** 预算（字符）：0 / null = 不限 */
  maxChars: number | null;
  withinBudget: boolean;
  /** 超出预算多少字符（没超 = 0） */
  overChars: number;
  /** ok = 可以落盘；warn = 可以落盘但有要提醒的；reject = 不该落盘 */
  verdict: 'ok' | 'warn' | 'reject';
  problems: string[];
  warnings: string[];
}

/**
 * 合并预演（C7，2026-12-30）：落盘之前先出一份报告——只看、不写。
 *  · 长度兜底：合并体不到原文 30% → reject；
 *  · 预算：给了 maxChars 且合并体超出 → reject（预算不是建议，是上限："绝不超预算、绝不静默回滚"）；
 *  · 覆盖检查：原文里整个消失的行 → warn（列出来给人看；落不落由调用方按报告决定）。
 */
export function previewMerge(
  sources: Array<{ name: string; content: string }>,
  merged: string,
  opts: { maxChars?: number | null } = {},
): MergePreview {
  const text = String(merged ?? '').trim();
  const sourceText = sources.map(s => s.content).join('\n');
  const sourceChars = sources.reduce((n, s) => n + s.content.length, 0);
  const lengthOk = text.length > 0 && text.length >= sourceChars * MERGE_MIN_RATIO;
  const maxChars = opts.maxChars && opts.maxChars > 0 ? opts.maxChars : null;
  const overChars = maxChars !== null ? Math.max(0, text.length - maxChars) : 0;
  const coverage = rewriteCoverage(sourceText, text);
  const vanished = vanishedLines(sourceText, text);
  const problems: string[] = [];
  const warnings: string[] = [];
  if (!lengthOk) problems.push(`合并结果疑似丢内容（长度异常）：合并体 ${text.length} 字符，不到原文 ${sourceChars} 字符的 ${Math.round(MERGE_MIN_RATIO * 100)}%`);
  if (overChars > 0) problems.push(`合并体超出预算 ${overChars} 字符（合并体 ${text.length} 字符，预算 ${maxChars}）`);
  if (vanished.length > 0) {
    const listed = vanished.slice(0, MERGE_VANISHED_LISTED).map(l => `「${l}」`).join('、');
    warnings.push(`有 ${vanished.length} 行原文在合并体里整个消失（最多列 ${MERGE_VANISHED_LISTED} 条）：${listed}${vanished.length > MERGE_VANISHED_LISTED ? '…' : ''}`);
  }
  return {
    sourceChars, mergedChars: text.length, lengthOk, coverage, vanished: vanished.slice(0, MERGE_VANISHED_LISTED),
    maxChars, withinBudget: overChars === 0, overChars,
    verdict: problems.length > 0 ? 'reject' : warnings.length > 0 ? 'warn' : 'ok',
    problems, warnings,
  };
}

/** 全保留合并核心（手动 API 与自动整理共用）：内容一条不丢，仅按主题重组。落盘前先过预演：reject → 抛错、一个文件都不动 */
export async function mergeInto(
  svc: MemoryService,
  llm: LlmChat,
  names: string[],
  target: string,
  opts: { maxChars?: number | null } = {},
): Promise<{ mergedChars: number; preview: MergePreview }> {
  const contents = names.map(n => ({ name: n, content: svc.read(n)?.content ?? '' }));
  const res = await llm.chat({ messages: [{ role: 'user', content: buildMergePrompt(contents) }], maxTokens: 16384 });
  const merged = String(res.content ?? '').trim();
  const preview = previewMerge(contents, merged, opts);
  if (preview.verdict === 'reject') throw new Error(`${preview.problems.join('；')}，已放弃写盘`);
  commitMerge(svc, names, target, merged);
  return { mergedChars: merged.length, preview };
}

/**
 * 落盘一次合并（手动合并与自动整理共用）：所有参与文件（含目标）先整份备份进 .history/，
 * 目标写入合并体，其余文件删除，并留一份清单（merge-<时间戳>.json）记录"谁并进了谁、备份在哪"——
 * 撤销整理（undoLastMerge）靠它。合并后的信任取最严、来源取最宽（任一来源未审即未审，任一外部即外部）。
 */
export function commitMerge(svc: MemoryService, names: string[], target: string, merged: string): { removed: string[]; stamp: string } {
  const root = resolve(svcDirPath(svc));
  const histDir = join(root, '.history');
  mkdirSync(histDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backups: Record<string, string> = {};
  const removed: string[] = [];
  // basename 防穿越 — 只操作记忆目录内的文件
  for (const raw of [...new Set([...names, target])]) {
    const safe = basename(raw);
    const abs = join(root, safe);
    if (!existsSync(abs) || safe === '.consolidate-state.json') continue;
    // 同一毫秒内同名会覆盖（与 MemoryService.backup 同一个坑）——撞名时加序号
    let backup = `${stamp}--${safe}`;
    for (let n = 2; existsSync(join(histDir, backup)); n++) backup = `${stamp}-${n}--${safe}`;
    copyFileSync(abs, join(histDir, backup));
    backups[safe] = backup;
  }
  svc.write(target, merged, svc.mergeProvenance(names));
  for (const raw of names) {
    const safe = basename(raw);
    if (safe === target) continue;
    const abs = join(root, safe);
    if (existsSync(abs) && safe !== '.consolidate-state.json') {
      unlinkSync(abs);
      removed.push(safe);
    }
  }
  // 清单名带递增序号：同一毫秒内的两次合并也能分出先后（撤销时按名字排序取最近一次）——
  // 此前只用时间戳命名，同一毫秒内后一份清单会盖掉前一份，第一次合并就撤不回来了
  const seq = readdirSync(histDir).filter((f) => MERGE_MANIFEST.test(f)).length;
  writeFileSync(join(histDir, `merge-${stamp}-${String(seq).padStart(6, '0')}.json`), JSON.stringify({ version: 1, at: new Date().toISOString(), target, sources: names.map((n) => basename(n)), backups, removed }, null, 2), 'utf-8');
  return { removed, stamp };
}

/** 可撤销的合并清单的文件名：merge-<时间戳>.json（时间戳里只有数字、连字符、T、Z） */
const MERGE_MANIFEST = /^merge-[0-9TZ-]+(-\d{6})?\.json$/;
const BACKUP_FILE = /^[0-9TZ-]+--[\w\u4e00-\u9fa5.-]+\.md$/;

/**
 * 撤销最近一次合并：被并入的文件从备份恢复，目标文件回到合并前的样子。
 * 撤销本身可回滚——动手前先把目标文件的当前内容备份进 .history/。
 * 整理之后又被新建的同名文件不覆盖（如实报告为 skipped）。没有可撤销的合并时返回 undone=false。
 */
export function undoLastMerge(svc: MemoryService): { undone: false } | { undone: true; target: string; restored: string[]; skipped: string[]; at: string } {
  const root = resolve(svcDirPath(svc));
  const histDir = join(root, '.history');
  if (!existsSync(histDir)) return { undone: false };
  const manifests = readdirSync(histDir).filter((f) => MERGE_MANIFEST.test(f)).sort();
  const latest = manifests[manifests.length - 1];
  if (!latest) return { undone: false };
  let manifest: any;
  try { manifest = JSON.parse(readFileSync(join(histDir, latest), 'utf-8')); } catch { return { undone: false }; }
  const target = basename(String(manifest.target ?? ''));
  if (!target.endsWith('.md') || !manifest.backups || typeof manifest.backups !== 'object') return { undone: false };
  const stamp = latest.slice('merge-'.length, -'.json'.length);
  // 撤销本身可回滚：目标文件当前的样子先备份
  svc.backup(target);
  const restored: string[] = [];
  const skipped: string[] = [];
  const members: string[] = Array.isArray(manifest.removed) ? manifest.removed.map((s: unknown) => basename(String(s))) : [];
  for (const name of [...new Set([target, ...members])]) {
    const backup = String(manifest.backups[name] ?? '');
    if (!BACKUP_FILE.test(backup) || !backup.endsWith(`--${name}`)) continue;
    const src = join(histDir, backup);
    if (!existsSync(src)) continue;
    if (name !== target && existsSync(join(root, name))) { skipped.push(name); continue; }
    copyFileSync(src, join(root, name));
    if (name !== target) restored.push(name);
  }
  renameSync(join(histDir, latest), join(histDir, `merge-${stamp}.undone.json`));
  return { undone: true, target, restored, skipped, at: String(manifest.at ?? '') };
}

function svcDirPath(svc: MemoryService): string {
  return (svc as any).dirPath as string;
}

/**
 * 超量自动整理：文件数 > maxFiles 时，LLM 分组（名称+预览决策）→ 组内全保留合并。
 * 节流：整理状态文件记录上次运行时间，间隔 < 1 小时不重复跑。
 */
export async function autoConsolidate(
  svc: MemoryService,
  llm: LlmChat | undefined,
  maxFiles = 15,
): Promise<{ ran: boolean; groups?: number; note?: string }> {
  try {
    if (!llm || llm.isDemoMode?.()) return { ran: false, note: 'LLM 不可用，跳过' };
    const files = svc.list().map(f => f.name);
    if (files.length <= maxFiles) return { ran: false };

    // 节流（1 小时）
    const statePath = join(resolve(svcDirPath(svc)), '.consolidate-state.json');
    try {
      if (existsSync(statePath)) {
        const last = Number(JSON.parse(readFileSync(statePath, 'utf-8')).lastRun ?? 0);
        if (Date.now() - last < 60 * 60 * 1000) return { ran: false, note: '节流中（1 小时内已整理过）' };
      }
    } catch { /* 状态损坏按未整理处理 */ }
    mkdirSync(join(resolve(svcDirPath(svc))), { recursive: true });
    writeFileSync(statePath, JSON.stringify({ lastRun: Date.now() }), 'utf-8');

    // 分组决策（只看名称+预览，不看全文 — 决策轻量）
    const prompt =
      `The memory library has grown to ${files.length} files and needs consolidation down to 5-12 topic files (aim for fewer, keep topics natural).\n` +
      `Existing files (name + content preview):\n${filePreviews(svc)}\n\n` +
      `Group related files so each group merges into ONE file. Rules: every file must appear in exactly one group; ` +
      `groups of size 1 stay unchanged; choose the most descriptive name in each group as target (keep exact filename). ` +
      `Aim for the fewest sensible groups. Reply JSON only: {"groups":[{"target":"<filename>","sources":["a.md","b.md"]}]}`;
    const res = await llm.chat({ messages: [{ role: 'user', content: prompt }], jsonMode: true, maxTokens: 16384 });
    const parsed = safeJson(res.content);
    const groups = Array.isArray(parsed?.groups) ? parsed.groups : [];
    // 安全校验：sources 和 target 必须都是记忆库内的真实文件（防 LLM 输出路径穿越）
    const knownFiles = new Set(svc.list().map(f => f.name));
    const valid = groups.filter((g: any) =>
      Array.isArray(g.sources) && g.sources.length > 1 &&
      typeof g.target === 'string' &&
      knownFiles.has(g.target) &&
      (g.sources as string[]).every((s: string) => knownFiles.has(s)) &&
      (g.sources as string[]).includes(g.target)
    ) as Array<{ target: string; sources: string[] }>;
    if (valid.length === 0) return { ran: false, note: '无有效分组建议' };

    let done = 0;
    for (const g of valid) {
      try {
        await mergeInto(svc, llm, g.sources, g.target);
        done++;
      } catch { /* 单组失败不影响其余组 */ }
    }
    return { ran: done > 0, groups: done };
  } catch (err: any) {
    return { ran: false, note: `整理失败: ${err?.message ?? err}` };
  }
}

function safeJson(text: string): any | null {
  const t = String(text ?? '').trim();
  if (!t) return null;
  try { return JSON.parse(t); } catch { /* */ }
  const s = t.indexOf('{'), e = t.lastIndexOf('}');
  if (s >= 0 && e > s) { try { return JSON.parse(t.slice(s, e + 1)); } catch { return null; } }
  return null;
}
