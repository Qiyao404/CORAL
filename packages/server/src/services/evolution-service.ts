import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, copyFileSync } from 'fs';
import { createHash } from 'crypto';
import { join, resolve, dirname } from 'path';
import { parseSkillMd } from '../skill-runtime/skill-resolver.js';
import { validateSkillName } from '../skill-runtime/skill-writer.js';
import { droppedEffectDeclarations, readSkillFrontmatter, effectsDroppedMessage } from '../skill-runtime/skill-effects.js';
import { applyProfileInsights, type ProfileInsight } from './user-profile-service.js';
import { appendAdoption, listAdoptions, type SkillAdoptionRecord } from './skill-adoption-store.js';
import type { FilesystemSkillRegistry } from '../skill-runtime/filesystem-registry.js';

/**
 * 运行后蒸馏管线（自进化闭环的落地）：run 正常完成后，至多发起**一次** LLM 蒸馏，
 * 按优先级产生至多一条"演化提议"——
 *
 *  ① skill_revision（技能使用中自改进）：本 run 用过的技能 × 负信号（技能调用失败 /
 *     门禁打回 / 子代理失败 ≥2）→ LLM 起草该技能的修订稿
 *  ② skill_new（复杂任务技能化提议）：步数 ≥12 且工具调用 ≥15 且未走 ① → LLM 从
 *     任务轨迹起草一份新技能草案
 *  ③ profile_update（画像演化提议）：步数 ≥8、距上次 ≥24h 且未走 ①② → LLM 从
 *     轨迹提炼画像增补点
 *
 * 全部提议只入库不动现场：技能修订/新技能需用户在技能页确认后落盘（旧版备份进
 * .history/，热重载即时生效）；画像增补在设置页确认后并入画像。与信任分级哲学
 * 一致——agent 可以提议，人决定采纳。
 */

export type ProposalKind = 'skill_revision' | 'skill_new' | 'profile_update' | 'memory_rewrite';

/**
 * 经验条目结构（cue/lesson/evidence/confidence）：让每条提议自带
 * "什么场景适用、教训是什么、轨迹里凭什么、有多大把握"——用户审核时
 * 不必读全文即可判断，也为未来的按条检索/淘汰保留结构。
 */
export interface ExperienceEntry {
  /** 触发线索：什么任务场景/症状下该想起这条经验 */
  cue: string;
  /** 核心教训：具体应该怎么调整做法 */
  lesson: string;
  /** 轨迹证据：观察依据来自哪次执行的什么现象 */
  evidence: string;
  /** LLM 自评置信度 0-1（仅供人审参考，非客观度量） */
  confidence: number;
  /**
   * 起草这份提议时技能清单（SKILL.md）的哈希（2026-12-25）。技能后来改了就对不上 → 条目标"过期"。
   * 存量提议没有这个字段：不知道就不标。
   */
  skillFingerprint?: string;
}

/** 技能清单文本的哈希——与解析清单时的 fileHash 同一个算法（skill-resolver.ts），才能和磁盘上现在的版本比 */
function skillFingerprintOf(skillMdText: string): string {
  return createHash('sha256').update(skillMdText).digest('hex');
}

/** LLM 原始输出 → 合法经验条目（字段截断 + 置信度夹取；缺关键字段返回 null） */
function sanitizeExperience(raw: any, skillFingerprint?: string): ExperienceEntry | null {
  if (!raw || typeof raw !== 'object') return null;
  const cue = typeof raw.cue === 'string' ? raw.cue.trim().slice(0, 200) : '';
  const lesson = typeof raw.lesson === 'string' ? raw.lesson.trim().slice(0, 300) : '';
  const evidence = typeof raw.evidence === 'string' ? raw.evidence.trim().slice(0, 300) : '';
  if (!cue || !lesson) return null; // 触发线索与教训是骨架，缺一不立
  let confidence = Number(raw.confidence);
  if (!Number.isFinite(confidence)) confidence = 0.5;
  return { cue, lesson, evidence: evidence || '(轨迹尾部观察)', confidence: Math.min(1, Math.max(0, confidence)), ...(skillFingerprint ? { skillFingerprint } : {}) };
}

export interface EvolutionProposal {
  id: string;
  kind: ProposalKind;
  runId: string;
  /** skill_revision / skill_new：技能名；profile_update：无 */
  skillName?: string;
  /** 给用户看的一段话：为什么提议这个改动 */
  rationale: string;
  /** skill_*：完整 SKILL.md 文本；profile_update：insights 数组 */
  content: string | Array<ProfileInsight>;
  /** 经验条目（skill_* 提议携带；存量提议与画像提议无此字段） */
  experience?: ExperienceEntry;
  status: 'pending' | 'accepted' | 'rejected';
  createdAt: string;
  decidedAt?: string;
  /** 裁决时用户填的理由（可留空；没填就没有这个字段） */
  decisionReason?: string;
  /**
   * 提议是不是过期了：经验条目带的指纹和磁盘上现在的技能清单对不上（技能起草后改过 / 被删）。
   * 不落盘——每次列出来时现算。没有指纹的存量提议不带这个字段（不知道，不冒充"没过期"）。
   */
  experienceStale?: boolean;
}

export type ConsiderOutcome =
  /** 立了一条提议 */
  | { kind: 'proposal'; proposalKind: ProposalKind }
  /** 问过模型、结论是不改（哪个阶段说的、为什么，见事件载荷） */
  | ({ kind: 'no_change' } & EvolutionNoChangePayload)
  /** 没问模型（任务不够格 / 名额被占着） */
  | { kind: 'not_asked' }
  /** 蒸馏本身出错了（已打日志，不影响 run） */
  | { kind: 'failed'; message: string };

export type NoChangeStage = 'skill_revision' | 'skill_new' | 'profile_update';

/**
 * "看过但决定不改"的事件载荷（evolution.no_change，2026-12-25）。以前只有"提出改动"才留痕，
 * 事后分不清一次任务是"没什么可学的"还是"有问题、但证据不支持改"。
 */
export interface EvolutionNoChangePayload {
  stage: NoChangeStage;
  /** skip = 模型看过轨迹，认为证据不支持改动；invalid = 模型给了稿，但稿没过校验 */
  outcome: 'skip' | 'invalid';
  /** skip：模型的话（只回了一个 skip 时为空）；invalid：没过校验的原因 */
  note: string;
  skillName?: string;
}

/** 一个阶段的蒸馏结果 */
type DraftResult =
  | { made: true }
  | { made: false; asked: true; payload: EvolutionNoChangePayload }
  | { made: false; asked: false };

const MADE: DraftResult = { made: true };
const NOT_ASKED: DraftResult = { made: false, asked: false };
const noChange = (stage: NoChangeStage, outcome: 'skip' | 'invalid', note: string, skillName?: string): DraftResult =>
  ({ made: false, asked: true, payload: { stage, outcome, note, ...(skillName ? { skillName } : {}) } });

/** skip 后面跟着一句话就留下原话（截 300 字）；只回了一个 skip 就不留废话 */
function skipNote(rationale: unknown): string {
  const text = String(rationale ?? '').trim();
  return /^skip[.!。]?$/i.test(text) ? '' : text.slice(0, 300);
}

/** 模型没给出能用的 JSON */
const NO_DRAFT = '模型没有给出可用的稿子';

export interface ConsiderRunInput {
  runId: string;
  goal: string;
  steps: number;
  toolCalls: number;
  /** 本 run 用过的技能名（不含 skill_ 前缀） */
  skillsUsed: string[];
  /** 负信号：技能调用失败（tool=skill_ 前缀，含错误摘要） */
  skillFailures: Array<{ tool: string; errorPreview: string }>;
  /** 负信号计数：门禁打回 / 子代理失败 */
  gateRejections: number;
  subagentFailures: number;
  /** 轨迹尾部（供 LLM 蒸馏上下文） */
  transcriptTail: string;
  /** 留痕出口：问过模型而结论是不改时，发一条 evolution.no_change 到这个 run 的事件流（可不给） */
  onEvent?: (type: 'evolution.no_change', payload: EvolutionNoChangePayload) => void;
}

interface LlmChat {
  chat(req: { messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>; jsonMode?: boolean; maxTokens?: number }): Promise<{ content: string }>;
  isDemoMode?(): boolean;
}

const PROFILE_THROTTLE_MS = 24 * 60 * 60 * 1000;
const MAX_PENDING_PER_TARGET = 3;
const MAX_TRANSCRIPT_CHARS = 6000;

export class EvolutionService {
  private dataDir: string;
  private storePath: string;
  private statePath: string;
  private proposals: EvolutionProposal[] = [];
  private deps: { llm: LlmChat; skillsDir: string; registry: FilesystemSkillRegistry; memoryDir?: string };

  constructor(
    deps: { llm: LlmChat; skillsDir: string; registry: FilesystemSkillRegistry; memoryDir?: string },
    dataDir: string,
  ) {
    this.deps = deps;
    this.dataDir = dataDir;
    this.storePath = join(dataDir, 'evolution', 'proposals.json');
    this.statePath = join(dataDir, 'evolution', 'state.json');
    this.load();
  }

  /** 依赖补绑（宿主字段初始化先于构造注入时使用） */
  rebind(deps: { llm: LlmChat; skillsDir: string; registry: FilesystemSkillRegistry; memoryDir?: string }): void {
    this.deps = { ...this.deps, ...deps };
  }

  private load(): void {
    try {
      if (existsSync(this.storePath)) {
        const parsed = JSON.parse(readFileSync(this.storePath, 'utf-8'));
      this.proposals = Array.isArray(parsed) ? parsed : []; // 非数组（文件损坏）按空处理
      }
    } catch { this.proposals = []; }
  }

  private persist(): void {
    // 原子写：先写 tmp 再 rename（崩溃时不会留下截断的 JSON）
    mkdirSync(dirname(this.storePath), { recursive: true });
    const tmp = this.storePath + '.tmp';
    writeFileSync(tmp, JSON.stringify(this.proposals, null, 2), 'utf-8');
    renameSync(tmp, this.storePath);
  }

  private readState(): Record<string, unknown> {
    try {
      if (existsSync(this.statePath)) return JSON.parse(readFileSync(this.statePath, 'utf-8'));
    } catch { /* */ }
    return {};
  }

  private writeState(s: Record<string, unknown>): void {
    mkdirSync(dirname(this.statePath), { recursive: true });
    const tmp = this.statePath + '.tmp';
    writeFileSync(tmp, JSON.stringify(s, null, 2), 'utf-8');
    renameSync(tmp, this.statePath);
  }

  list(status?: 'pending' | 'accepted' | 'rejected'): EvolutionProposal[] {
    const all = [...this.proposals].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const scoped = status ? all.filter(p => p.status === status) : all;
    return scoped.map(p => {
      const stale = this.experienceStaleOf(p);
      return stale === undefined ? p : { ...p, experienceStale: stale };
    });
  }

  /** 经验条目是否已过期：true / false；条目没带指纹、或不是技能类提议 → undefined（无从判断） */
  private experienceStaleOf(p: EvolutionProposal): boolean | undefined {
    const fingerprint = p.experience?.skillFingerprint;
    if (!fingerprint || !p.skillName) return undefined;
    if (p.kind !== 'skill_revision' && p.kind !== 'skill_new') return undefined;
    const current = this.readCurrentSkillMd(p.skillName);
    if (current === null) {
      // 新技能草案：技能还没建出来，谈不上过期；修订提议：它要改的那一版已经不在了
      return p.kind === 'skill_new' ? false : true;
    }
    return skillFingerprintOf(current) !== fingerprint;
  }

  /**
   * run 完成后的入口（fire-and-forget；内部吞错不伤主流程）。
   * 返回这次复盘的结论：立了提议 / 看过但决定不改 / 没问模型 / 出错。
   * "看过但不改"经 onEvent 留痕（见 EvolutionNoChangePayload）；没问过模型的不留——那是"没看"，不是"看过不改"。
   */
  async considerRun(input: ConsiderRunInput): Promise<ConsiderOutcome> {
    try {
      if (this.deps.llm.isDemoMode?.()) return { kind: 'not_asked' };
      const transcript = input.transcriptTail.slice(0, MAX_TRANSCRIPT_CHARS);
      // 第一条"不改"的结论（放对象里：闭包中赋值的变量，类型检查看不到它变过）
      const seen: { noChange: EvolutionNoChangePayload | null } = { noChange: null };
      // 问过模型而结论是不改 → 留痕；留痕本身出错不影响复盘
      const trace = (r: DraftResult): DraftResult => {
        if (!r.made && r.asked) {
          seen.noChange ??= r.payload;
          try { input.onEvent?.('evolution.no_change', r.payload); } catch { /* */ }
        }
        return r;
      };

      // ① 技能修订：用过技能 + 负信号足够 + 该技能没有未决提议
      const negativeSignals = input.skillFailures.length + input.gateRejections + input.subagentFailures;
      if (input.skillsUsed.length > 0 && negativeSignals >= 2) {
        // 选失败最集中的技能（attribute：失败的 skill_* 调用），否则第一个用过的
        const failCounts = new Map<string, number>();
        for (const f of input.skillFailures) failCounts.set(f.tool, (failCounts.get(f.tool) ?? 0) + 1);
        const target = [...failCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0]
          ?? `skill_${input.skillsUsed[0]}`;
        const skillName = target.replace(/^skill_/, '');
        if (this.pendingCount('skill_revision', skillName) === 0) {
          if (trace(await this.draftRevision(input, skillName, transcript)).made) return { kind: 'proposal', proposalKind: 'skill_revision' };
        }
      }

      // ② 新技能提议：复杂任务（步数与调用密度）且无修订
      if (input.steps >= 12 && input.toolCalls >= 15) {
        if (this.pendingCount('skill_new') === 0) {
          if (trace(await this.draftNewSkill(input, transcript)).made) return { kind: 'proposal', proposalKind: 'skill_new' };
        }
      }

      // ③ 画像增补：节流 24h
      const state = this.readState();
      const last = Number(state.lastProfileProposalAt ?? 0);
      if (input.steps >= 8 && Date.now() - last > PROFILE_THROTTLE_MS) {
        if (this.pendingCount('profile_update') === 0) {
          if (trace(await this.draftProfileUpdate(input, transcript)).made) {
            this.writeState({ ...state, lastProfileProposalAt: Date.now() });
            return { kind: 'proposal', proposalKind: 'profile_update' };
          }
        }
      }
      return seen.noChange ? { kind: 'no_change', ...seen.noChange } : { kind: 'not_asked' };
    } catch (err: any) {
      const message = err?.message ?? String(err);
      console.warn(`[演化管线] run ${input.runId} 蒸馏失败（不影响 run）: ${message}`);
      return { kind: 'failed', message };
    }
  }

  /** 这个技能（或全部）的采纳记录，新的在前 */
  listAdoptions(skillName?: string): SkillAdoptionRecord[] {
    return listAdoptions(this.dataDir, skillName);
  }

  pendingCount(kind: ProposalKind, skillName?: string): number {
    return this.proposals.filter(p =>
      p.status === 'pending' && p.kind === kind &&
      (skillName === undefined || p.skillName === skillName)
    ).length;
  }

  /**
   * 记忆改写提议（离线对账 Dreaming 的产物入口）：审计发现记忆条目与历史轨迹
   * 矛盾时调用。同一文件同时最多一条未决（重复审计不刷屏）。仍走人审闸门。
   */
  proposeMemoryRewrite(input: {
    file: string;
    current: string;
    proposed: string;
    evidence: string;
    rationale: string;
    experience?: ExperienceEntry;
  }): EvolutionProposal | null {
    if (this.pendingCount('memory_rewrite', input.file) > 0) return null;
    return this.addProposal({
      kind: 'memory_rewrite', runId: 'dream-audit', skillName: input.file,
      rationale: input.rationale.slice(0, 500),
      content: input.proposed,
      experience: input.experience ?? {
        cue: `记忆条目 ${input.file} 的内容`,
        lesson: '与历史执行轨迹矛盾的记忆必须改写，否则会级联误导后续会话',
        evidence: input.evidence.slice(0, 300),
        confidence: 0.7,
      },
    });
  }

  private addProposal(p: Omit<EvolutionProposal, 'id' | 'status' | 'createdAt'>): EvolutionProposal | null {
    const proposal: EvolutionProposal = {
      ...p,
      id: `evo_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
      status: 'pending',
      createdAt: new Date().toISOString(),
    };
    // 上限保护：全库最多保留 60 条。先淘汰最旧的"已裁决"提议；库里全是待处理时拒收新提议（刹车）——
    // 人还没看过的提议绝不静默丢弃（此前 slice(-60) 不分状态，最旧的待处理提议会被悄悄挤掉）
    if (this.proposals.length >= 60) {
      const decided = this.proposals.findIndex((p) => p.status !== 'pending');
      if (decided < 0) {
        console.warn('[演化管线] 提议库已有 60 条待处理提议，暂不收录新提议（请先在设置页处理）');
        return null;
      }
      this.proposals.splice(decided, 1);
    }
    this.proposals.push(proposal);
    this.persist();
    return proposal;
  }

  private readCurrentSkillMd(skillName: string): string | null {
    try {
      const p = join(this.deps.skillsDir, skillName, 'SKILL.md');
      if (!existsSync(p)) return null;
      return readFileSync(p, 'utf-8');
    } catch { return null; }
  }

  /** ① 技能修订稿 */
  private async draftRevision(input: ConsiderRunInput, skillName: string, transcript: string): Promise<DraftResult> {
    const current = this.readCurrentSkillMd(skillName);
    if (!current) return NOT_ASKED;
    const failures = input.skillFailures
      .map(f => `- ${f.tool}: ${f.errorPreview}`)
      .join('\n')
      .slice(0, 1500);
    const prompt =
      `A skill named "${skillName}" was used in an agent task and hit problems. Draft a REVISED version of its SKILL.md.\n\n` +
      `== Task goal ==\n${input.goal.slice(0, 500)}\n\n` +
      `== Observed failures (negative signals) ==\n${failures || '(indirect: gate rejections / subagent failures while this skill was in play)'}\n` +
      `Gate rejections: ${input.gateRejections}, subagent failures: ${input.subagentFailures}\n\n` +
      `== Transcript tail ==\n${transcript.slice(0, 2500)}\n\n` +
      `== Current SKILL.md ==\n${current.slice(0, 6000)}\n\n` +
      `Keep the skill's applicability preconditions explicit (when it applies, what it assumes); never generalize a narrow lesson into a universal rule.\n\n` +
      `Return JSON: {"rationale": "1-2 sentences on what to fix and why", "revisedSkillMd": "the complete revised SKILL.md text (keep frontmatter fields; improve instructions/edge cases that caused failures)", "experience": {"cue": "the task situation/symptom where this lesson applies (e.g. 'counting tasks on wikis that expose an API')", "lesson": "the concrete adjustment to make (e.g. 'prefer the platform API over HTML parsing')", "evidence": "what was observed in THIS run that supports it", "confidence": 0.0-1.0}}.` +
      ` Keep the skill's language (Chinese stays Chinese). Only revise if you can identify a concrete improvement; otherwise return {"rationale": "skip"}.`;
    const res = await this.deps.llm.chat({ messages: [{ role: 'user', content: prompt }], jsonMode: true, maxTokens: 6000 });
    const parsed = safeJson(res.content);
    if (!parsed) return noChange('skill_revision', 'invalid', NO_DRAFT, skillName);
    if (/skip/i.test(String(parsed.rationale ?? ''))) return noChange('skill_revision', 'skip', skipNote(parsed.rationale), skillName);
    if (typeof parsed.revisedSkillMd !== 'string' || parsed.revisedSkillMd.length < 50) {
      return noChange('skill_revision', 'invalid', '修订稿不完整', skillName);
    }
    if (!this.addProposal({
      kind: 'skill_revision', runId: input.runId, skillName,
      rationale: String(parsed.rationale ?? '').slice(0, 500),
      content: parsed.revisedSkillMd,
      // 指纹取起草时磁盘上那一版（经验是对着它总结的）
      ...(sanitizeExperience(parsed.experience, skillFingerprintOf(current)) ? { experience: sanitizeExperience(parsed.experience, skillFingerprintOf(current))! } : {}),
    })) return NOT_ASKED;
    return MADE;
  }

  /** ② 新技能草案 */
  private async draftNewSkill(input: ConsiderRunInput, transcript: string): Promise<DraftResult> {
    const existing = new Set(this.deps.registry.listAll().map((s: any) => s.name ?? s.manifest?.name).filter(Boolean));
    const prompt =
      `An agent just completed a complex task. Decide whether the approach is worth persisting as a reusable skill, and draft it.\n\n` +
      `== Task goal ==\n${input.goal.slice(0, 600)}\n\n` +
      `== Steps: ${input.steps}, tool calls: ${input.toolCalls} ==\n` +
      `== Transcript tail ==\n${transcript.slice(0, 3500)}\n\n` +
      `Existing skills (do NOT duplicate): ${[...existing].join(', ')}\n\n` +
      `Keep the skill's applicability preconditions explicit (when it applies, what it assumes); never generalize a narrow lesson into a universal rule.\n\n` +
      `Return JSON: {"name": "kebab-case-name", "rationale": "why this deserves to be a skill (1-2 sentences)", "skillMd": "complete SKILL.md with frontmatter (name/version/description/domain/capabilities/input_schema/execution_mode: llm_only/status: stable/tags/source: user) and a Chinese instruction body", "experience": {"cue": "the task situation where this skill applies", "lesson": "the working approach distilled from this run", "evidence": "what in THIS run showed the approach works or hurts", "confidence": 0.0-1.0}}.` +
      ` If the task is a one-off not worth persisting, return {"rationale": "skip"}.`;
    const res = await this.deps.llm.chat({ messages: [{ role: 'user', content: prompt }], jsonMode: true, maxTokens: 6000 });
    const parsed = safeJson(res.content);
    if (!parsed) return noChange('skill_new', 'invalid', NO_DRAFT);
    if (/skip/i.test(String(parsed.rationale ?? ''))) return noChange('skill_new', 'skip', skipNote(parsed.rationale));
    if (!parsed.skillMd) return noChange('skill_new', 'invalid', NO_DRAFT);
    let name = String(parsed.name ?? '').trim();
    try { validateSkillName(name); } catch { return noChange('skill_new', 'invalid', '技能名不合法', name.slice(0, 100)); }
    if (existing.has(name)) return noChange('skill_new', 'invalid', '技能名已被占用', name);
    if (this.pendingCount('skill_new', name) >= MAX_PENDING_PER_TARGET) return noChange('skill_new', 'invalid', '同名提议已在待裁决里', name);
    if (!this.addProposal({
      kind: 'skill_new', runId: input.runId, skillName: name,
      rationale: String(parsed.rationale ?? '').slice(0, 500),
      content: String(parsed.skillMd),
      // 新技能还没有"现在这一版"：指纹取草案本身——采纳后落盘的就是它，之后再改就对不上了
      ...(sanitizeExperience(parsed.experience, skillFingerprintOf(String(parsed.skillMd))) ? { experience: sanitizeExperience(parsed.experience, skillFingerprintOf(String(parsed.skillMd)))! } : {}),
    })) return NOT_ASKED;
    return MADE;
  }

  /** ③ 画像增补点 */
  private async draftProfileUpdate(input: ConsiderRunInput, transcript: string): Promise<DraftResult> {
    const prompt =
      `From the transcript tail of a completed agent task, extract at most 2 NEW durable insights about the USER ` +
      `(interests, expertise, working style, goals). Only include what is clearly evident; skip if nothing new.\n\n` +
      `== Task goal ==\n${input.goal.slice(0, 300)}\n\n== Transcript tail ==\n${transcript.slice(0, 3000)}\n\n` +
      `Return JSON: {"insights": [{"field": "one of: interest|expertise|goal|output_format|language|detail_level|tone|role|name", "value": "short value (<=60 chars)", "reason": "evidence in one short sentence"}]}.` +
      ` Empty array if nothing durable.`;
    const res = await this.deps.llm.chat({ messages: [{ role: 'user', content: prompt }], jsonMode: true, maxTokens: 1500 });
    const parsed = safeJson(res.content);
    const insights = Array.isArray(parsed?.insights) ? parsed.insights.slice(0, 2) : [];
    const clean = insights.filter((i: any) => i && typeof i.field === 'string' && typeof i.value === 'string' && i.value.trim());
    if (clean.length === 0) return noChange('profile_update', 'skip', '');
    if (!this.addProposal({
      kind: 'profile_update', runId: input.runId,
      rationale: clean.map((i: any) => `${i.field}: ${String(i.value).slice(0, 60)}（${String(i.reason ?? '').slice(0, 80)}）`).join('；'),
      content: clean.map((i: any) => ({ field: i.field, value: String(i.value).slice(0, 200), reason: String(i.reason ?? '').slice(0, 200) })),
    })) return NOT_ASKED;
    return MADE;
  }

  /**
   * 用户裁决：接受 → 落地（技能写盘 + 热重载 / 画像并入）；拒绝 → 归档。
   * opts.reason：裁决时填的一句理由（可留空，截 500 字）。记在提议上；技能类采纳时再写一条采纳记录
   * （数据目录 evolution/adoptions.json：技能名 + 版本号 + 清单哈希 + 旧版本号，见 skill-adoption-store.ts）——
   * 提议库有上限、已裁决的会被淘汰，理由要跟着技能版本留得久。
   */
  async decide(id: string, accept: boolean, opts: { allowEffectDrop?: boolean; reason?: string } = {}): Promise<{ ok: boolean; message: string }> {
    const p = this.proposals.find(x => x.id === id);
    if (!p) return { ok: false, message: '提议不存在' };
    if (p.status !== 'pending') return { ok: false, message: `提议已处于 ${p.status} 状态` };
    const reason = typeof opts.reason === 'string' ? opts.reason.trim().slice(0, 500) : '';
    // 落地成功后记下：有理由才在提议上加字段（没填的存量形状不变）
    const settle = () => { if (reason) p.decisionReason = reason; };

    if (accept) {
      if (p.kind === 'skill_revision' || p.kind === 'skill_new') {
        const name = p.skillName!;
        try { validateSkillName(name); } catch { return { ok: false, message: `技能名非法: ${name}` }; }
        const skillDir = resolve(this.deps.skillsDir, name);
        const target = join(skillDir, 'SKILL.md');
        const content = String(p.content);
        const proposed = parseSkillMd(skillDir, content);
        if (proposed?.name !== name) {
          return { ok: false, message: '技能清单无效或名称不匹配，提议仍待处理' };
        }
        // 修订稿把现有清单里的效果声明弄丢了 → 不落地（这些声明决定模型代码要不要人工审批、外部内容带不带
        // 来源标记，见 skill-effects.ts）。修订稿是模型整份重写的清单，提示词没点名要保留的行就会丢。
        // 放在一切落盘动作之前。这份修订稿没法改，也不直接作废——提议卡随"待裁决"列表清空而整体消失，
        // 作废的话拒绝的原因就看不到了；留在列表里，由用户点「拒绝」归档
        if (p.kind === 'skill_revision' && existsSync(target) && !opts.allowEffectDrop) {
          const dropped = droppedEffectDeclarations(readSkillFrontmatter(target), {
            accepts_code: proposed.acceptsCode,
            sandboxed: proposed.sandboxed,
            brings_external_content: proposed.bringsExternalContent,
          });
          if (dropped.length > 0) {
            return { ok: false, message: `${effectsDroppedMessage(name, dropped)} 这份修订提议没法采纳，仍待处理（原技能未改动）——请点「拒绝」归档。` };
          }
        }
        const hadPrevious = existsSync(target);
        const previousVersion = hadPrevious ? parseSkillMd(skillDir)?.version ?? null : null;
        let backupFile: string | null = null;
        mkdirSync(skillDir, { recursive: true });
        // 旧版备份进 .history/（存在才备份）
        if (hadPrevious) {
          const histDir = join(skillDir, '.history');
          mkdirSync(histDir, { recursive: true });
          backupFile = `${new Date().toISOString().replace(/[:.]/g, '-')}.md`;
          copyFileSync(target, join(histDir, backupFile));
        }
        writeFileSync(target + '.tmp', content, 'utf-8');
        renameSync(target + '.tmp', target);
        try {
          if (!await this.deps.registry.reloadSkill(name)) {
            return { ok: false, message: '技能已写盘但加载失败，提议仍待处理' };
          }
        } catch (err: any) {
          return { ok: false, message: `技能已写盘但重载失败: ${err?.message ?? err}` };
        }
        // 采纳记录：理由 + 采纳后是哪一版（此刻从磁盘重新解析——清单哈希要的是落地后的这一版）。
        // 写不进去不算采纳失败：技能已经在盘上、也已经热加载；只打日志
        const applied = parseSkillMd(skillDir);
        try {
          appendAdoption(this.dataDir, {
            skillName: name,
            kind: p.kind,
            proposalId: p.id,
            runId: p.runId,
            decidedAt: new Date().toISOString(),
            reason,
            version: applied?.version ?? '',
            contentHash: applied?.contentHash ?? '',
            previousVersion,
            backupFile,
          });
        } catch (err: any) {
          console.warn(`[演化管线] 技能 ${name} 的采纳记录没写进去（技能已采纳）: ${err?.message ?? err}`);
        }
        settle();
        p.status = 'accepted'; p.decidedAt = new Date().toISOString();
        this.persist();
        return { ok: true, message: `技能 ${name} 已${p.kind === 'skill_revision' ? '更新' : '创建'}并热加载` };
      }
      if (p.kind === 'profile_update') {
        const applied = applyProfileInsights(p.content as Array<ProfileInsight>);
        settle();
        p.status = 'accepted'; p.decidedAt = new Date().toISOString();
        this.persist();
        return { ok: true, message: applied ? '画像已更新' : '画像无需变更（可能已存在）' };
      }
      if (p.kind === 'memory_rewrite') {
        // 离线对账产物：改写前备份原文件进 memory/.history/（改写也是可回退的）
        if (!this.deps.memoryDir) return { ok: false, message: '未配置记忆目录，无法落盘' };
        const { MemoryService, rewriteCoverage, isLossyRewrite, keepSuperseded, vanishedLines } = await import('./memory-service.js');
        const svc = new MemoryService(this.deps.memoryDir);
        const name = p.skillName!;
        if (!svc.exists(name)) {
          p.status = 'rejected'; p.decidedAt = new Date().toISOString();
          this.persist();
          return { ok: false, message: `记忆文件 ${name} 已不存在（可能已被整理/删除），提议作废` };
        }
        const current = svc.read(name)?.content ?? '';
        const rewritten = String(p.content ?? '');
        // 内容保护（REG-38）：改写只应修正矛盾的那一两处。原文的条目整条整条消失（超过三分之一）、
        // 或整体内容大半不在改写稿里 = 疑似丢内容 — 拒绝落盘（原文件一字未动），提议作废；
        // 确需精简由用户直接编辑记忆文件。阈值经真实数据校准（正常改写不拦）
        const coverage = rewriteCoverage(current, rewritten);
        if (isLossyRewrite(coverage)) {
          p.status = 'rejected'; p.decidedAt = new Date().toISOString();
          this.persist();
          return {
            ok: false,
            message: `改写稿让原文 ${coverage.total} 条内容里的 ${coverage.vanished} 条整个消失（整体保留 ${Math.round(coverage.recall * 100)}%），疑似丢失内容 — 已拒绝落盘（原文件未动）。如确需精简，请直接编辑记忆文件。`,
          };
        }
        // 改写稿让哪几条旧说法整个消失了 → 它们不直接抹掉，留在文件末尾、标"已被取代"（查得到以前怎么说；
        // 检索时降权，对账 / 丢内容保护不再把它们当成现状）。没有整条消失的，用户批准什么就写什么
        const supersededNow = vanishedLines(current, rewritten).length;
        const written = supersededNow > 0
          ? keepSuperseded(rewritten, current, `对账改写（${new Date().toISOString().slice(0, 10)}）：以下是被改写后的说法取代的旧内容，仅作历史参考，不要再当成现状`)
          : rewritten;
        // 改写前备份原文件进 memory/.history/（改写也是可回退的）— 文件名带原文件名，便于找回
        svc.backup(name);
        svc.write(name, written);
        settle();
        p.status = 'accepted'; p.decidedAt = new Date().toISOString();
        this.persist();
        return {
          ok: true,
          message: supersededNow > 0
            ? `记忆 ${name} 已按对账结果改写（原文件备份 .history/）；被取代的 ${supersededNow} 条旧说法留在文件末尾并已标明，检索时降权`
            : `记忆 ${name} 已按对账结果改写（原文件备份 .history/）`,
        };
      }
    }
    settle();
    p.status = 'rejected'; p.decidedAt = new Date().toISOString();
    this.persist();
    return { ok: true, message: '已拒绝' };
  }
}

function safeJson(text: string): any | null {
  const t = String(text ?? '').trim();
  if (!t) return null;
  try { return JSON.parse(t); } catch { /* 继续尝试子串 */ }
  const start = t.indexOf('{');
  const end = t.lastIndexOf('}');
  if (start >= 0 && end > start) {
    try { return JSON.parse(t.slice(start, end + 1)); } catch { return null; }
  }
  return null;
}
