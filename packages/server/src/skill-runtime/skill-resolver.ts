import { readFileSync, existsSync, readdirSync } from 'fs';
import { resolve, join } from 'path';
import { createHash } from 'crypto';
import matter from 'gray-matter';
import type { ParsedSkillManifest, SkillSource } from '../types/index.js';

/**
 * 解析 SKILL.md 文件，提取 Frontmatter 元数据和 Prompt 正文
 * v1.1.0：新增 source / created_by / creator_session_id /
 *         consumes_company_profile / empty_when / default / input_keys 字段。
 * 缺省 source 视为 builtin（兼容 v1.0.0 无 source 字段的 SKILL.md）。
 */
/**
 * 技能目录的内容哈希：按相对路径排序，把每个文件的"路径 + 内容"喂给 sha256。
 * 不算内容的目录：.history（版本备份）、node_modules（依赖）、__pycache__ / .git / *.pyc（缓存）。
 */
export function hashSkillDir(skillDir: string): string {
  const IGNORED_DIRS = new Set(['.history', 'node_modules', '__pycache__', '.git']);
  const files: string[] = [];
  const walk = (dir: string, rel: string) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.name.startsWith('.') && entry.isDirectory() && IGNORED_DIRS.has(entry.name)) continue;
      if (IGNORED_DIRS.has(entry.name)) continue;
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(join(dir, entry.name), relPath);
      else if (!entry.name.endsWith('.pyc')) files.push(relPath);
    }
  };
  walk(skillDir, '');
  files.sort();
  const h = createHash('sha256');
  for (const rel of files) {
    h.update(rel).update('\0');
    try { h.update(readFileSync(join(skillDir, rel))); } catch { /* 读不了的文件跳过 */ }
    h.update('\0');
  }
  return h.digest('hex');
}

export function parseSkillMd(skillDir: string, proposedContent?: string): ParsedSkillManifest | null {
  const skillMdPath = join(skillDir, 'SKILL.md');
  if (proposedContent === undefined && !existsSync(skillMdPath)) return null;

  try {
    const raw = proposedContent ?? readFileSync(skillMdPath, 'utf-8');
    const { data: fm, content: prompt } = matter(raw);

    if (!fm.name || !fm.version || !fm.description || !fm.execution_mode) {
      console.warn(`[Skill 解析] 缺少必填字段: ${skillDir}`);
      return null;
    }

    const fileHash = createHash('sha256').update(raw).digest('hex');
    // 整包哈希按磁盘上的目录算（校验「提议稿」时也不例外：提议稿还没落盘，没有整包可言）
    const contentHash = hashSkillDir(skillDir);

    let referenceContent: string | undefined;
    const refPath = join(skillDir, 'reference.md');
    if (existsSync(refPath)) {
      referenceContent = readFileSync(refPath, 'utf-8');
    }

    const source: SkillSource = (fm.source === 'user') ? 'user' : 'builtin';

    return {
      name: fm.name,
      version: fm.version || '1.0.0',
      description: fm.description,
      domain: fm.domain || 'general',
      capabilities: fm.capabilities || [],
      inputSchema: fm.input_schema || { type: 'object', properties: {} },
      outputSchema: fm.output_schema || { type: 'object', properties: {} },
      executionMode: fm.execution_mode,
      scriptEntry: fm.script_entry,
      scriptRuntime: fm.script_runtime,
      scriptTimeoutMs: fm.script_timeout_ms,
      humanGate: fm.human_gate ?? false,
      acceptsCode: fm.accepts_code === true,
      sandboxed: fm.sandboxed === true,
      bringsExternalContent: fm.brings_external_content === true,
      xPlanning: (fm as any)['x-planning'],
      estimatedDurationMs: fm.estimated_duration_ms || 10000,
      costLevel: fm.cost_level || 'low',
      status: fm.status || 'stable',
      tags: fm.tags || [],
      skillDirPath: resolve(skillDir),
      promptContent: prompt.trim(),
      referenceContent,
      loadedAt: new Date().toISOString(),
      fileHash,
      contentHash,
      source,
      createdBy: fm.created_by,
      creatorSessionId: fm.creator_session_id,
      consumesCompanyProfile: Boolean(fm.consumes_company_profile),
      emptyWhen: Array.isArray(fm.empty_when) ? fm.empty_when : undefined,
      defaultInput: typeof fm.default === 'object' && fm.default !== null ? fm.default : undefined,
      inputKeys: Array.isArray(fm.input_keys) ? fm.input_keys : undefined,
    };
  } catch (err) {
    console.error(`[Skill 解析] 解析失败: ${skillDir}`, err);
    return null;
  }
}
