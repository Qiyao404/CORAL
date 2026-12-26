import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, writeFileSync, statSync } from 'fs';
import { join, resolve } from 'path';

/**
 * M1-11（D18）：文件式长期记忆 — `data/memory/` 目录 + Markdown 文件。
 *
 * 设计原则：
 *  · 零新依赖：search 是关键词 grep（空格分词 AND 语义），个人量级足够
 *  · 透明可编辑：记忆就是用户能直接打开修改的文本（个人工具的信任基础）
 *  · 不做向量库（M4 后可议 sqlite-vec 插件位）
 */

const MAX_CONTENT_CHARS = 64 * 1024;
const MAX_FILES = 500;
const MAX_NAME_CHARS = 64;
const NAME_ALLOWED = /[^\w\u4e00-\u9fa5.-]/g; // 允许：字母数字下划线连字符点号与中文

/** 信任分级：agent 写入默认 unreviewed；用户确认过内容属实 → reviewed */
export type MemoryTrust = 'unreviewed' | 'reviewed';

const TRUST_MARKER = /<!--\s*trust:\s*(unreviewed|reviewed)\s*-->/;

/** 来源标记：external = 从网页、搜索结果或工具输出读到的（未经验证的外部材料）；其余来源不写标记 */
export type MemorySource = 'user' | 'inferred' | 'external';

const SOURCE_MARKER = /<!--\s*source:\s*(external)\s*-->/;
/** 文件头部的信任 / 来源标记（写回时先摘掉再按本次调用重写，避免重复） */
const HEAD_MARKERS = /^(?:<!--\s*(?:trust:\s*(?:unreviewed|reviewed)|source:\s*external)\s*-->\s*)+/;

function trustOf(head: string): MemoryTrust {
  const m = TRUST_MARKER.exec(head);
  return m ? (m[1] as MemoryTrust) : 'reviewed';
}
function sourceOf(head: string): 'external' | undefined {
  return SOURCE_MARKER.test(head) ? 'external' : undefined;
}
/** 只读文件头 256 字节（list 不必把整个文件读进来） */
function readHead(abs: string): string {
  try {
    const fd = openSync(abs, 'r');
    try {
      const buf = Buffer.alloc(256);
      const n = readSync(fd, buf, 0, 256, 0);
      return buf.toString('utf-8', 0, n);
    } finally {
      closeSync(fd);
    }
  } catch {
    return '';
  }
}

export interface MemoryFileMeta {
  name: string;
  size: number;
  modifiedAt: string;
  /** 信任级别（读文件头标记得出；无标记 = reviewed） */
  trust: MemoryTrust;
  /** 文件头部是否真有信任标记。无标记的旧文件按已审对待，但并不是人审过的 — 界面据此不冒充"已审" */
  trustMarked?: boolean;
  /** 外部读到的内容带来源标记 */
  source?: 'external';
}

export interface MemorySearchMatch {
  file: string;
  line: number;
  text: string;
  /** 这一行在一段"已被取代"的旧说法里（见 supersededLines）：照样搜得到，但已降权，不要再当成现状 */
  superseded?: boolean;
}

export interface MemoryReadResult {
  content: string;
  truncated: boolean;
  size: number;
  /** 文件头部的信任标记（无标记 = 用户手工创建/编辑过，视为 reviewed） */
  trust: MemoryTrust;
  /** 外部来源标记（从网页、搜索结果或工具输出读到的——未经验证） */
  source?: 'external';
}

/**
 * 写入前掩码密钥（确定性规则）。记忆是明文 Markdown，会被检索并注入后续每一次会话的上下文——密钥不该进去。
 * 只认确切的密钥形态（已知前缀、Bearer、私钥块、"key = 长值"的赋值），
 * 不按"看起来像随机串"猜（提交哈希、普通标识不受影响）。
 */
const SECRET_PATTERNS: Array<{ re: RegExp; keepPrefix: boolean }> = [
  { re: /\bsk-[A-Za-z0-9_-]{20,}/g, keepPrefix: false },
  { re: /\bgh[pousr]_[A-Za-z0-9_]{30,}/g, keepPrefix: false },
  { re: /\bAKIA[0-9A-Z]{16}\b/g, keepPrefix: false },
  { re: /\bAIza[0-9A-Za-z_-]{35}\b/g, keepPrefix: false },
  { re: /\bxox[baprs]-[A-Za-z0-9-]{10,}/g, keepPrefix: false },
  { re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|(?![\s\S]))/g, keepPrefix: false },
  { re: /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/g, keepPrefix: false },
  { re: /(\b(?:api[_-]?key|access[_-]?token|secret|password|passwd|token)\s*[:=]\s*)[A-Za-z0-9_\-./+=]{12,}(?!\S)/g, keepPrefix: true },
];
export function maskSecrets(text: string): string {
  let out = text;
  for (const { re, keepPrefix } of SECRET_PATTERNS) {
    out = out.replace(re, keepPrefix ? '$1[已脱敏]' : '[已脱敏]');
  }
  return out;
}

export class MemoryService {
  private dir: string;

  constructor(memoryDir: string) {
    this.dir = resolve(memoryDir);
  }

  get dirPath(): string {
    return this.dir;
  }

  private ensure(): void {
    if (!existsSync(this.dir)) mkdirSync(this.dir, { recursive: true });
  }

  /** 文件名消毒：去路径分隔符与非法字符，补 .md 后缀；非法（清洗后为空/仅点号）返回 null */
  sanitizeName(raw: string): string | null {
    let name = String(raw ?? '').trim().replace(NAME_ALLOWED, '-').replace(/\/|\\/g, '-');
    if (!name || /^[.-]+$/.test(name)) return null;
    if (name.length > MAX_NAME_CHARS) name = name.slice(0, MAX_NAME_CHARS);
    if (!name.endsWith('.md')) name += '.md';
    return name;
  }

  list(): MemoryFileMeta[] {
    if (!existsSync(this.dir)) return [];
    const out: MemoryFileMeta[] = [];
    for (const f of readdirSync(this.dir)) {
      if (!f.endsWith('.md')) continue;
      const abs = join(this.dir, f);
      try {
        const st = statSync(abs);
        const head = readHead(abs);
        out.push({ name: f, size: st.size, modifiedAt: st.mtime.toISOString(), trust: trustOf(head), trustMarked: TRUST_MARKER.test(head), ...(sourceOf(head) ? { source: 'external' as const } : {}) });
      } catch { /* 并发删除竞态，跳过 */ }
      if (out.length >= MAX_FILES) break;
    }
    out.sort((a, b) => b.modifiedAt.localeCompare(a.modifiedAt));
    return out;
  }

  read(name: string): MemoryReadResult | null {
    const safe = this.sanitizeName(name);
    if (!safe) return null;
    const abs = join(this.dir, safe);
    if (!existsSync(abs)) return null;
    const text = readFileSync(abs, 'utf-8');
    // 读取上限比写入上限宽 1KB — 写入截断时追加的标记行（约 30 字符）不会被二次切掉
    const READ_LIMIT = MAX_CONTENT_CHARS + 1024;
    const truncated = text.length > READ_LIMIT;
    const head = text.slice(0, 200);
    return {
      content: truncated ? text.slice(0, READ_LIMIT) : text,
      truncated,
      size: text.length,
      // 无标记 = 用户手工维护的内容，天然可信
      trust: trustOf(head),
      // 外部读到的内容带来源标记（未经验证——引用前要核对）
      ...(sourceOf(head) ? { source: 'external' as const } : {}),
    };
  }

  /** 文件是否已存在（防覆盖守卫用） */
  exists(name: string): boolean {
    const safe = this.sanitizeName(name);
    return Boolean(safe && existsSync(join(this.dir, safe)));
  }

  /**
   * 标记信任级别：reviewed = 用户确认内容属实（重写头部标记；无标记则插入）。
   * 只动头部标记行，不碰正文 — 用户编辑过的内容保持原样。
   */
  setTrust(name: string, trust: MemoryTrust): boolean {
    const safe = this.sanitizeName(name);
    if (!safe) return false;
    const abs = join(this.dir, safe);
    if (!existsSync(abs)) return false;
    let text = readFileSync(abs, 'utf-8');
    const marker = `<!-- trust: ${trust} -->`;
    if (TRUST_MARKER.test(text.slice(0, 200))) {
      text = text.replace(TRUST_MARKER, marker);
    } else {
      text = `${marker}\n\n${text}`;
    }
    writeFileSync(abs, text, 'utf-8');
    return true;
  }

  write(name: string, content: string, opts: { markTruncated?: boolean; trust?: MemoryTrust; source?: MemorySource; noEscalation?: boolean } = {}): { name: string; bytes: number; truncated: boolean } {
    const safe = this.sanitizeName(name);
    if (!safe) throw new Error(`非法记忆文件名: ${name}`);
    let truncated = false;
    if (content.length > MAX_CONTENT_CHARS) {
      content = content.slice(0, MAX_CONTENT_CHARS);
      truncated = true;
      if (opts.markTruncated !== false) {
        content += '\n\n[...写入时超长，已截断]';
      }
    }
    this.ensure();
    const abs = join(this.dir, safe);
    // REG-19：更新既有文件且调用方未显式指定信任级别 → 沿用原文件头部标记。
    // 此前只有显式传 trust 才写标记，于是并入/合并/蒸馏写回后，agent 写的
    // unreviewed 文件一律被洗成 reviewed（"无标记 = 用户手编"的语义被误用）。
    content = maskSecrets(content);
    // ── 信任级别（只回答"这个文件的内容经用户确认过没有"）──
    // 调用方显式指定 > 正文自带 / 原文件的标记（REG-19：unreviewed 不被洗成 reviewed）> 不写标记（用户手编）
    const declared = opts.source;
    const contentHead = content.slice(0, 200);
    let trust = opts.trust;
    if (!trust) {
      const own = TRUST_MARKER.exec(contentHead);
      if (own) trust = own[1] as MemoryTrust;
    }
    const exists = existsSync(abs);
    const prevHead = exists ? readFileSync(abs, 'utf-8').slice(0, 200) : '';
    if (exists && !trust) {
      const prev = TRUST_MARKER.exec(prevHead);
      if (prev) trust = prev[1] as MemoryTrust;
    }
    // noEscalation（HTTP 写入接口专用，2026-12-17）：这条通道不得抬高信任级别。
    // 此前往接口的正文头部写一句 "trust: reviewed"，一条没核实的内容就成了"已审"——绕过了人工确认。
    //   · 新文件一律未审（正文自称不算数，也不冒充"用户手编"）
    //   · 未审文件不因正文自称变成已审；没有标记的旧文件保持没有标记
    //   · 已审文件被编辑后保持已审——这是给设置页的人工编辑留的
    // 把内容升到"已审"只有一条路：POST /api/memory/review（人点的）。
    if (opts.noEscalation) {
      const prev = exists ? TRUST_MARKER.exec(prevHead) : null;
      if (!exists) trust = 'unreviewed';
      else if (trust === 'reviewed' && prev?.[1] !== 'reviewed') {
        trust = prev?.[1] === 'unreviewed' ? 'unreviewed' : undefined;
      }
    }
    // ── 来源（只回答"内容是不是从外部材料读来的"）──
    // external = 外部读到的（标外部并降为未审）；user = 用户亲口说的（显式摘掉外部标记）；
    // 未交代 / inferred = 沿用：正文自带 > 原文件的标记（和信任标记同样的保护，不因后续更新而丢失）
    let source: 'external' | undefined;
    if (declared === 'external') source = 'external';
    else if (declared === 'user') source = undefined;
    else if (SOURCE_MARKER.test(contentHead)) source = 'external';
    else if (exists && SOURCE_MARKER.test(prevHead)) source = 'external';
    if (declared === 'external') trust = 'unreviewed';
    // 头部的标记先摘掉，再按本次的结果写回（避免重复；声明 user 时外部标记不再写回；
    // noEscalation 把自称的"已审"摘掉之后不一定要写回别的标记，所以只要没定级别就摘）
    if (trust || source || declared === 'user' || (opts.noEscalation && !trust)) content = content.replace(HEAD_MARKERS, '');
    if (source) content = `<!-- source: external -->\n\n${content}`;
    if (trust) content = `<!-- trust: ${trust} -->\n\n${content}`;
    writeFileSync(abs, content, 'utf-8');
    return { name: safe, bytes: Buffer.byteLength(content, 'utf-8'), truncated };
  }

  /** 改写前备份：原文件整份拷进 .history/<时间戳>--<文件名>（失败返回 null，不阻塞写入） */
  backup(name: string): string | null {
    const safe = this.sanitizeName(name);
    if (!safe) return null;
    const abs = join(this.dir, safe);
    if (!existsSync(abs)) return null;
    try {
      const histDir = join(this.dir, '.history');
      mkdirSync(histDir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      // 同一毫秒内对同一文件的两次备份会同名、后一次覆盖前一次（撤销整理时，安全备份会盖掉"合并前的备份"）——撞名时加序号
      let target = join(histDir, `${stamp}--${safe}`);
      for (let n = 2; existsSync(target); n++) target = join(histDir, `${stamp}-${n}--${safe}`);
      copyFileSync(abs, target);
      return target;
    } catch {
      return null;
    }
  }

  /** 合并若干文件后的信任与来源：信任取最严（任一未审即未审），来源取最宽（任一外部即外部） */
  mergeProvenance(names: string[]): { trust: MemoryTrust; source?: 'external' } {
    let trust: MemoryTrust = 'reviewed';
    let source: 'external' | undefined;
    for (const n of names) {
      const r = this.read(n);
      if (!r) continue;
      if (r.trust === 'unreviewed') trust = 'unreviewed';
      if (r.source === 'external') source = 'external';
    }
    return source ? { trust, source } : { trust };
  }

  /** 关键词检索：空格分词，行内 AND 语义（全部命中才算匹配），大小写不敏感。
   *  混合排序（A3）：新近度加权（文件按修改时间倒序扫描 + 文件尾部"近期小节"加成——
   *  问现状优先取最新条）+ 实体加成（查询词命中已知实体索引——同一实体的零散记录被串起来） */
  search(query: string, maxMatches = 50, opts: { entityIndex?: Record<string, string[]> } = {}): { matches: (MemorySearchMatch & { score?: number })[]; scannedFiles: number; truncated: boolean } {
    const terms = String(query ?? '').trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (terms.length === 0) return { matches: [], scannedFiles: 0, truncated: false };

    const matches: Array<MemorySearchMatch & { score: number }> = [];
    let scannedFiles = 0;
    let truncated = false;

    for (const meta of this.list()) { // list 已按修改时间倒序 — 文件级新近度天然有序
      scannedFiles++;
      const text = this.read(meta.name)?.content;
      if (!text) continue;
      const lines = text.split('\n');
      const superseded = supersededLines(text);
      for (let i = 0; i < lines.length; i++) {
        const lower = lines[i].toLowerCase();
        if (terms.every(t => lower.includes(t))) {
          // ── 排序分 ──
          let score = 1;
          // 行级新近度：文件尾部的"近期小节"（追加式归档 — 越靠后越新）
          if (lines.length - i <= 40) score += 0.4;
          // 实体加成：查询词命中已知实体（B5 索引 — 同一实体的零散记录被串起来）
          for (const t of terms) {
            const known = opts.entityIndex?.[t];
            if (known?.includes(meta.name)) score += 0.5;
            else if (known) score += 0.2; // 实体存在但本文件未提 — 轻加成（同实体互串）
          }
          // 已被取代的旧说法：只降权、不过滤（乘完之后一定排在任何没被取代的命中后面）
          if (superseded[i]) score *= SUPERSEDED_WEIGHT;
          // 注：AND 行内匹配下"统计特异性"无法改变排序（匹配行必含全部查询词 →
          // 词在匹配文件中的分布恒同）— 不设该信号；语义级 OR 召回+排序留作后续
          matches.push({ file: meta.name, line: i + 1, text: lines[i].slice(0, 300), score, ...(superseded[i] ? { superseded: true } : {}) });
          if (matches.length >= maxMatches * 2) break; // 收集超采样，排序后截断
        }
      }
      if (matches.length >= maxMatches * 2) { truncated = true; break; }
    }
    matches.sort((a, b) => b.score - a.score);
    const capped = matches.slice(0, maxMatches);
    if (matches.length > maxMatches) truncated = true;
    return { matches: capped, scannedFiles, truncated };
  }
}

// ─── 会话结束记忆整理（可选，默认开启；demo 模式跳过）──────────────────────

export interface DistillItem {
  filename: string;
  content: string;
}

/**
 * LLM 提炼本次 run 值得长期保留的内容并写入 memory/。
 * 返回写入结果；LLM 输出非法/无值得保留 → 空数组（绝不因整理失败影响 run）。
 */
/** 长期记忆一次写入的落地方式：created 新建 / merged 全保留合并 / appended 原文不动只追加新增行 */
export type DistillWriteMode = 'created' | 'merged' | 'appended';

export interface DistillResult {
  longTermWritten: Array<{ name: string; bytes: number; mode?: DistillWriteMode }>;
  sessionFiles: Array<{ filename: string; summary: string }>;
  sessionPoints: string[];
  /** 本次 run 中做出的决策（what + why — 决策带原因才能指导后续会话） */
  decisions: Array<{ what: string; why: string }>;
  /** 接力记录：中断处/下一步/阻塞（下次续接会话的开场简报） */
  handoff: { leftOff: string; nextSteps: string[]; blockers: string[] } | null;
}

export async function distillMemory(
  llm: { complete(messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>, options?: any): Promise<{ content: string }> },
  service: MemoryService,
  transcript: string,
  sessionContext?: {
    addFileSummary(sessionId: string, filename: string, summary: string): void;
    addKeyPoint(sessionId: string, point: string): void;
    addDecision?(sessionId: string, what: string, why: string): void;
    setHandoff?(sessionId: string, handoff: { leftOff: string; nextSteps: string[]; blockers: string[] }): void;
  },
  sessionId?: string
): Promise<DistillResult> {
  const system = `You maintain TWO memory tiers of a personal agent runtime.

TIER 1 — LONG-TERM MEMORY (data/memory/): ONLY universal facts that apply across ALL future sessions:
- User preferences (output format, language, tone, review style)
- Corrections the user made ("don't do X, do Y instead")
- Project conventions and facts (names, goals, tech stack of ongoing projects)
- Lessons learned (tool quirks, environment issues encountered repeatedly)
- STICTLY EXCLUDE: file contents, file summaries, document analysis results, task-specific data.
  These are SESSION-scoped and belong in Tier 2. If the transcript is mostly about analyzing
  a specific document, the only long-term memory should be things like "user prefers tables"
  — NOT what the document said.

TIER 2 — SESSION CONTEXT: File summaries and task-specific facts from THIS conversation.
- Summarize each analyzed file in 2-5 sentences (what it contains, key conclusions)
- Record task progress points ("completed X, pending Y")
- Record DECISIONS made in this run: each with what was decided AND why (the why is what
  makes a decision useful later — without it the next session cannot judge whether to keep it)
- Record a HANDOFF for the next session: where work left off (left_off, ≤20 words),
  concrete next steps (next_steps), and anything blocked (blockers). Empty if fully done.

Rules:
- Prefer updating an existing topic file over creating near-duplicates.
- Keep applicability conditions with the fact: if something holds only in a scope, version, time or project, write that limit on the same line — never generalize "only X" into "all".
- Long-term filenames: short kebab-case, e.g. user-preferences.md, project-x.md.
- Each long-term file: concise markdown, at most ~40 lines.
- Existing memory files are listed below WITH their current content. If (and only if) the transcript adds a
  genuinely new long-term fact to one of them, output that file again as the COMPLETE merged file: keep every
  existing line that is still true VERBATIM, then add the new lines. Never drop, rephrase or shorten existing
  lines — a file that comes back shorter is treated as a lossy rewrite and only its new lines are kept.
  If the transcript adds nothing new to a file, omit that file from your output.
Output STRICT JSON:
{"long_term": [{"filename": "...", "content": "..."}], "session_files": [{"filename": "...", "summary": "..."}], "session_points": ["..."], "decisions": [{"what": "...", "why": "..."}], "handoff": {"left_off": "...", "next_steps": ["..."], "blockers": ["..."]}}
Output empty arrays / null handoff if nothing is worth remembering. No prose, no code fences.`;

  const existing = existingLibraryContext(service);
  const clipped = transcript.slice(0, 60_000);

  let raw: string;
  try {
    const r = await llm.complete(
      [
        { role: 'system', content: system },
        { role: 'user', content: `Existing memory files:\n${existing}\n\n--- TRANSCRIPT ---\n${clipped}` },
      ],
      { temperature: 0.2, maxTokens: 3500 }
    );
    raw = r.content;
  } catch {
    return { longTermWritten: [], sessionFiles: [], sessionPoints: [], decisions: [], handoff: null }; // 整理失败不影响 run
  }

  const parsed = parseTwoTierDistill(raw);
  const written: DistillResult['longTermWritten'] = [];
  // Tier 1: 写入长期记忆（agent 写入默认 unreviewed — 用户确认属实后可标记 reviewed）。
  // REG-19：既有文件走行级全保留合并 — 模型看不到原文时回一份"全新的短文件"，
  // 整篇覆盖会让老事实静默蒸发；现在原文一条不丢，只有新增行进得来。
  const seen = new Set<string>();
  for (const item of parsed.long_term.slice(0, 8)) {
    const safe = service.sanitizeName(item.filename);
    if (!safe || seen.has(safe)) continue;
    seen.add(safe);
    try {
      if (service.exists(safe)) {
        const prev = service.read(safe);
        const merge = prev ? preserveMerge(prev.content, item.content) : null;
        if (!merge || merge.mode === 'unchanged') continue;
        service.backup(safe);
        const w = service.write(safe, merge.content);
        written.push({ ...w, mode: merge.mode });
      } else {
        const w = service.write(safe, item.content, { trust: 'unreviewed' });
        written.push({ ...w, mode: 'created' });
      }
    } catch { /* 跳过单文件失败 */ }
  }
  // Tier 2: 写入会话上下文
  if (sessionContext && sessionId) {
    for (const f of parsed.session_files.slice(0, 10)) {
      try { sessionContext.addFileSummary(sessionId, f.filename, f.summary); } catch { /* ignore */ }
    }
    for (const p of parsed.session_points.slice(0, 10)) {
      try { sessionContext.addKeyPoint(sessionId, p); } catch { /* ignore */ }
    }
    for (const d of parsed.decisions.slice(0, 10)) {
      try { sessionContext.addDecision?.(sessionId, d.what, d.why); } catch { /* ignore */ }
    }
    if (parsed.handoff) {
      try {
        sessionContext.setHandoff?.(sessionId, {
          leftOff: parsed.handoff.left_off,
          nextSteps: parsed.handoff.next_steps,
          blockers: parsed.handoff.blockers,
        });
      } catch { /* ignore */ }
    }
  }
  return {
    longTermWritten: written,
    sessionFiles: parsed.session_files,
    sessionPoints: parsed.session_points,
    decisions: parsed.decisions,
    handoff: parsed.handoff
      ? { leftOff: parsed.handoff.left_off, nextSteps: parsed.handoff.next_steps, blockers: parsed.handoff.blockers }
      : null,
  };
}

/** 解析两级输出 JSON */
function parseTwoTierDistill(raw: string): {
  long_term: DistillItem[];
  session_files: Array<{ filename: string; summary: string }>;
  session_points: string[];
  decisions: Array<{ what: string; why: string }>;
  handoff: { left_off: string; next_steps: string[]; blockers: string[] } | null;
} {
  const cleaned = raw.replace(/```json\n?/g, '').replace(/```\n?/g, '').trim();
  const tryParse = (text: string) => {
    try {
      const obj = JSON.parse(text);
      const handoffRaw = obj.handoff;
      const handoff =
        handoffRaw && typeof handoffRaw === 'object' && typeof handoffRaw.left_off === 'string'
          ? {
              left_off: String(handoffRaw.left_off).slice(0, 200),
              next_steps: Array.isArray(handoffRaw.next_steps) ? handoffRaw.next_steps.filter((x: any) => typeof x === 'string').slice(0, 6) : [],
              blockers: Array.isArray(handoffRaw.blockers) ? handoffRaw.blockers.filter((x: any) => typeof x === 'string').slice(0, 6) : [],
            }
          : null;
      return {
        long_term: Array.isArray(obj.long_term) ? obj.long_term.filter((x: any) => x?.filename && x?.content) : [],
        session_files: Array.isArray(obj.session_files) ? obj.session_files.filter((x: any) => x?.filename && x?.summary) : [],
        session_points: Array.isArray(obj.session_points) ? obj.session_points.filter((x: any) => typeof x === 'string') : [],
        decisions: Array.isArray(obj.decisions)
          ? obj.decisions.filter((x: any) => x && typeof x.what === 'string' && typeof x.why === 'string')
          : [],
        handoff,
      };
    } catch { return null; }
  };
  const direct = tryParse(cleaned);
  if (direct) return direct;
  // 括号兜底
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start >= 0 && end > start) {
    const bracket = tryParse(cleaned.slice(start, end + 1));
    if (bracket) return bracket;
  }
  return { long_term: [], session_files: [], session_points: [], decisions: [], handoff: null };
}

// ─── REG-19：既有文件的全保留合并 ──────────────────────────────────────────

/** 蒸馏上下文里带正文展示的既有文件数（按最近修改优先）与单文件字符上限 */
const DISTILL_SHOW_FILES = 12;
const DISTILL_FILE_CHARS = 2_500;

const TRUST_MARKER_AT_TOP = /^<!--\s*trust:\s*(unreviewed|reviewed)\s*-->\s*/;
function stripTrustMarker(text: string): string {
  return text.replace(TRUST_MARKER_AT_TOP, '');
}

/** 既有记忆库快照：最近修改的若干个带正文，其余只列文件名（模型要合并就必须先看到原文） */
function existingLibraryContext(service: MemoryService): string {
  const files = service.list();
  if (files.length === 0) return '(empty)';
  const blocks = files.slice(0, DISTILL_SHOW_FILES).map(f => {
    const body = stripTrustMarker(stripSuperseded(service.read(f.name)?.content ?? '')).trim();
    return `### ${f.name}\n${body.length > DISTILL_FILE_CHARS ? `${body.slice(0, DISTILL_FILE_CHARS)}\n…[truncated]` : body}`;
  });
  const rest = files.slice(DISTILL_SHOW_FILES).map(f => f.name);
  return blocks.join('\n\n') + (rest.length ? `\n\n### other files (content omitted)\n${rest.join(', ')}` : '');
}

const normLine = (s: string) => s.replace(/\s+/g, ' ').trim();
const isHeading = (t: string) => /^#{1,6}\s/.test(t);
const isMarkerLine = (t: string) => /^<!--.*-->$/.test(t);

// ─── 「已被取代」的段（2026-12-25）──────────────────────────────────────────
// 一条记忆被更新的说法取代后：旧的那条以前要么被整份改写掉（查不到来龙去脉），要么还留在文件里、
// 检索时和新的说法一样被打分——模型分不清哪条是现状。现在在旧的那一段上面加一行行级标记：
//     <!-- superseded: 被什么取代 / 为什么 -->
// 这一段：检索照样找得到，但降权（search）；对账、丢内容保护、会话结束整理都不把它当成现状。

/** 行级标记：一整行注释、以 superseded 开头 */
const SUPERSEDED_MARKER = /^<!--\s*superseded\b.*-->$/i;
/** 已被取代的行在检索里的权重：吃满"新近 + 实体"加成（1.9）也排不过一条没有任何加成的现行说法（1.0） */
const SUPERSEDED_WEIGHT = 0.25;

/**
 * 每一行是不是"已被取代"：标记行本身 + 它后面同一段里的行（到空行 / 标题 / 下一个注释标记为止）。
 * 按 split(/\r?\n/) 切出来的行一一对应。
 */
export function supersededLines(text: string): boolean[] {
  const flags: boolean[] = [];
  let inBlock = false;
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const t = raw.trim();
    if (SUPERSEDED_MARKER.test(t)) {
      inBlock = true;
      flags.push(true);
      continue;
    }
    if (!t || isHeading(t) || isMarkerLine(t)) inBlock = false;
    flags.push(inBlock);
  }
  return flags;
}

/** 去掉"已被取代"的段：给对账 / 会话结束整理看的文本（它们只该看到现状） */
export function stripSuperseded(text: string): string {
  const raw = String(text ?? '').split(/\r?\n/);
  const sup = supersededLines(raw.join('\n'));
  return raw.filter((_, i) => !sup[i]).join('\n');
}

/** 已被取代的段里的内容行（不含标记行；原样、去两头空白） */
function supersededContentLines(text: string): string[] {
  const raw = String(text ?? '').split(/\r?\n/);
  const sup = supersededLines(raw.join('\n'));
  return raw
    .filter((line, i) => sup[i] && !SUPERSEDED_MARKER.test(line.trim()))
    .map(l => l.trim())
    .filter(Boolean);
}

/**
 * 改写稿里"整个消失"的原文行（判定与 rewriteCoverage 的 vanished 同一条线：片段召回率过低）。
 * 原样返回（不归一化空白）；"已被取代"的段里的行不算——从现状里删掉它们不算消失。
 */
export function vanishedLines(existing: string, proposed: string): string[] {
  const raw = String(existing ?? '').split(/\r?\n/);
  const sup = supersededLines(raw.join('\n'));
  const proposedText = String(proposed ?? '');
  return raw
    .filter((line, i) => {
      const t = line.trim();
      return !sup[i] && !!t && !isHeading(t) && !isMarkerLine(t) && fragmentRecall(line, proposedText) < ITEM_VANISHED_BELOW;
    })
    .map(l => l.trim());
}

/**
 * 采纳改写时把"被取代的旧说法"留在文件末尾、带上标记：这次改写让它整个消失的行 + 文件里以前就标着的段
 * （下一次改写不把以前的段冲掉）。没有要留的 → 原样返回改写稿。
 */
export function keepSuperseded(proposed: string, existing: string, note: string): string {
  const keep = [...new Set([...vanishedLines(existing, proposed), ...supersededContentLines(existing)])];
  if (keep.length === 0) return proposed;
  return `${String(proposed).trimEnd()}\n\n<!-- superseded: ${note} -->\n${keep.join('\n')}\n`;
}

/** 事实行：非空、非标题、非注释标记、不在"已被取代"的段里（空白归一化后返回 — 逐行比较用） */
export function factLines(text: string): string[] {
  const raw = String(text ?? '').split(/\r?\n/);
  const sup = supersededLines(raw.join('\n'));
  return raw.map(normLine).filter((t, i) => t && !isHeading(t) && !isMarkerLine(t) && !sup[i]);
}

/** 一条原文内容在改写稿里的"片段召回率"低于它 = 这条内容整个消失了 */
const ITEM_VANISHED_BELOW = 0.25;
/** 消失的条目超过这个比例 = 疑似丢内容（改写只应修正矛盾的那一两处） */
const MAX_VANISHED_RATIO = 1 / 3;
/** 整体召回率的兜底：防"每条都被砍掉一大半、却没有一条完全消失"绕过条目计数。
 *  取值在两组实测数据中间：正常改写 0.58～0.62，丢内容 0.17～0.36 */
const MIN_OVERALL_RECALL = 0.45;

export interface RewriteCoverage {
  /** 原文的事实行数 */
  total: number;
  /** 在改写稿里原样保留的事实行数（空白差异忽略）— 仅供参考，真实改写常整体换说法 */
  kept: number;
  /** 在改写稿里"整个消失"的条目数 */
  vanished: number;
  /** 整体片段召回率（0–1）：原文的字符片段有多少出现在改写稿里 */
  recall: number;
}

const normForRecall = (s: string) => String(s ?? '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');

function charBigrams(s: string): Map<string, number> {
  const m = new Map<string, number>();
  for (let i = 0; i < s.length - 1; i++) {
    const g = s.slice(i, i + 2);
    m.set(g, (m.get(g) ?? 0) + 1);
  }
  return m;
}

/** 片段召回率：original 的字符二元组有多少出现在 proposed 里（对换说法、重排不敏感；内容整块消失才会掉） */
function fragmentRecall(original: string, proposed: string): number {
  const a = charBigrams(normForRecall(original));
  if (a.size === 0) return 1;
  const b = charBigrams(normForRecall(proposed));
  let common = 0;
  let total = 0;
  for (const [g, n] of a) {
    total += n;
    common += Math.min(n, b.get(g) ?? 0);
  }
  return total > 0 ? common / total : 1;
}

/**
 * 改写稿对原文的覆盖情况（REG-38）。为什么不用"逐行原样保留率"：真实数据校准发现，
 * 模型对记忆文件的正常改写会把每一条都换个说法（逐行保留率 0%），但没有任何一条内容消失；
 * 而丢内容的改写，特征是整条整条地不见。所以判定看"消失的条目"与"整体召回"。
 */
export function rewriteCoverage(existing: string, proposed: string): RewriteCoverage {
  const items = factLines(existing);
  const proposedText = String(proposed ?? '');
  const incoming = new Set(factLines(proposedText));
  return {
    total: items.length,
    kept: items.filter(line => incoming.has(line)).length,
    vanished: items.filter(line => fragmentRecall(line, proposedText) < ITEM_VANISHED_BELOW).length,
    recall: items.length > 0 ? fragmentRecall(items.join('\n'), proposedText) : 1,
  };
}

/**
 * 改写稿是否"疑似丢内容"。原文不足 3 条时不构成判断依据（改掉唯一那条正是改写的用途）。
 * 校准（阈值取自实测）：真实接受的一次正常改写 — 逐行原样保留 0/4，但消失 0/4 条、整体召回 0.62；
 * 内容等价的换说法 0 条消失、0.58；丢一半 3/5 条消失、0.36；丢大半 4/5、0.17。
 */
export function isLossyRewrite(c: RewriteCoverage): boolean {
  if (c.total < 3) return false;
  return c.vanished / c.total > MAX_VANISHED_RATIO || c.recall < MIN_OVERALL_RECALL;
}

/**
 * 行级全保留合并。判定只看"事实行"（非空、非标题、非信任标记），空白差异忽略：
 *  · incoming 覆盖了原文全部事实行且有新增 → merged：采用 incoming（标题可重组，事实可增补）
 *  · incoming 丢了事实行 → appended：原文一字不动，只把 incoming 里原文没有的行追加到尾部带日期的小节
 *  · 没有任何新增行 → unchanged（调用方跳过写入）
 * incoming 为空 → null（非法输出，跳过）。
 */
export function preserveMerge(
  existing: string,
  incoming: string,
  now = new Date(),
): { content: string; mode: 'merged' | 'appended' | 'unchanged' } | null {
  const inc = stripTrustMarker(String(incoming ?? '')).trim();
  if (!inc) return null;
  const existingLines = existing.split(/\r?\n/);
  const incomingLines = inc.split(/\r?\n/);
  // 与 factLines 同一套判定，只是这里手里已经是行数组
  const factsOf = (lines: string[]) => lines.map(normLine).filter(t => t && !isHeading(t) && !isMarkerLine(t));
  const incomingFacts = new Set(factsOf(incomingLines));
  const lost = factsOf(existingLines).filter(t => !incomingFacts.has(t));

  // 新增行：incoming 里原文没有的行（去重；标题与事实行同等对待 — 新小节连同标题一起追加）
  const known = new Set(existingLines.map(normLine));
  const fresh: string[] = [];
  for (const raw of incomingLines) {
    const n = normLine(raw);
    if (!n || known.has(n) || fresh.includes(n) || isMarkerLine(n)) continue;
    fresh.push(n);
  }

  if (lost.length === 0 && fresh.length === 0) return { content: existing, mode: 'unchanged' };
  if (lost.length === 0) return { content: inc, mode: 'merged' };
  if (fresh.length === 0) return { content: existing, mode: 'unchanged' };
  return {
    content: `${existing.trimEnd()}\n\n## ${now.toISOString().slice(0, 10)} · 会话结束整理新增\n${fresh.join('\n')}\n`,
    mode: 'appended',
  };
}


