import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, rmSync as rm } from 'fs';
import { tmpdir } from 'os';
import { createHash } from 'crypto';
import { join } from 'path';
import { FilesystemSkillRegistry } from '../../skill-runtime/filesystem-registry.js';
import { EvolutionService } from '../evolution-service.js';

/**
 * 经验条目绑定技能指纹（2026-12-25）：提议里的经验条目（适用场景 / 教训 / 依据）是对着"当时那一版技能"写的。
 * 以前条目不带版本信息——技能后来改了，条目看着还像是对的。
 * 现在：起草时记下技能清单（SKILL.md）的哈希；列提议时和磁盘上现在的清单比，对不上就标"过期"。
 * 只加不改：老提议的条目没有指纹 → 不标（不知道就不冒充"没过期"）。
 */

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'coral-evo-fp-')); });
afterEach(() => { rm(dir, { recursive: true, force: true }); });

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const md = (name: string, body: string, version = '1.0.0') => `---\nname: ${name}\nversion: ${version}\nexecution_mode: llm_only\ndescription: d\n---\n\n${body}`;
const EXPERIENCE = { cue: '在提供公开 API 的平台上做计数', lesson: '优先调平台 API', evidence: '手动翻页被门禁打回', confidence: 0.7 };

function make(reply: unknown, skillsDir = join(dir, 'skills')) {
  mkdirSync(skillsDir, { recursive: true });
  const registry = new FilesystemSkillRegistry(skillsDir);
  const svc = new EvolutionService({ llm: { chat: async () => ({ content: JSON.stringify(reply) }) }, skillsDir, registry }, dir);
  return { svc, registry, skillsDir };
}
const base = { goal: '统计页面数量', skillsUsed: [] as string[], skillFailures: [] as Array<{ tool: string; errorPreview: string }>, gateRejections: 0, subagentFailures: 0, transcriptTail: '...' };

async function pendingRevision(skillsDir: string, revised: string) {
  mkdirSync(join(skillsDir, 'alpha'), { recursive: true });
  writeFileSync(join(skillsDir, 'alpha', 'SKILL.md'), md('alpha', '旧版正文'), 'utf-8');
  const ctx = make({ rationale: '计数优先走 API', revisedSkillMd: revised, experience: EXPERIENCE }, skillsDir);
  await ctx.svc.considerRun({
    ...base, runId: 'run-1', steps: 9, toolCalls: 8, skillsUsed: ['alpha'],
    skillFailures: [{ tool: 'skill_alpha', errorPreview: 'E1' }, { tool: 'skill_alpha', errorPreview: 'E2' }],
  });
  const [p] = ctx.svc.list('pending');
  expect(p?.kind).toBe('skill_revision'); // 前提：修订提议立起来了
  return { ...ctx, proposal: p! };
}

describe('技能修订提议：经验条目带着起草时那一版的指纹', () => {
  it('条目带 skillFingerprint = 起草时磁盘上 SKILL.md 的哈希；技能没动过 → 不算过期', async () => {
    const skillsDir = join(dir, 'skills');
    const { svc, proposal } = await pendingRevision(skillsDir, md('alpha', '新版正文'));

    expect(proposal.experience?.skillFingerprint).toBe(sha(md('alpha', '旧版正文')));
    expect(svc.list('pending')[0].experienceStale).toBe(false);
    // 指纹不是存出来的字段：提议库文件里没有 experienceStale
    expect(readFileSync(join(dir, 'evolution', 'proposals.json'), 'utf-8')).not.toContain('experienceStale');
  });

  it('起草之后技能被改了（哪怕只是正文）→ 标过期', async () => {
    const skillsDir = join(dir, 'skills');
    const { svc } = await pendingRevision(skillsDir, md('alpha', '新版正文'));
    expect(svc.list('pending')[0].experienceStale).toBe(false); // 前提：改之前不算过期

    writeFileSync(join(skillsDir, 'alpha', 'SKILL.md'), md('alpha', '旧版正文', '1.0.1'), 'utf-8');

    expect(svc.list('pending')[0].experienceStale).toBe(true);
  });

  it('技能被删了 → 过期（它说的那一版已经不在了）', async () => {
    const skillsDir = join(dir, 'skills');
    const { svc } = await pendingRevision(skillsDir, md('alpha', '新版正文'));

    rm(join(skillsDir, 'alpha'), { recursive: true, force: true });

    expect(svc.list('pending')[0].experienceStale).toBe(true);
  });

  it('改回原样 → 指纹又对上了，不再算过期', async () => {
    const skillsDir = join(dir, 'skills');
    const { svc } = await pendingRevision(skillsDir, md('alpha', '新版正文'));
    writeFileSync(join(skillsDir, 'alpha', 'SKILL.md'), md('alpha', '中间改的一版'), 'utf-8');
    expect(svc.list('pending')[0].experienceStale).toBe(true);

    writeFileSync(join(skillsDir, 'alpha', 'SKILL.md'), md('alpha', '旧版正文'), 'utf-8');

    expect(svc.list('pending')[0].experienceStale).toBe(false);
  });
});

describe('新技能提议：指纹是草案正文的哈希', () => {
  const DRAFT = '---\nname: deploy-runbook\nversion: 2.3.0\ndescription: 部署排查\nexecution_mode: llm_only\n---\n\n# 部署排查\n\n步骤...';

  async function pendingNew(skillsDir: string) {
    const ctx = make({ name: 'deploy-runbook', rationale: '可复用', skillMd: DRAFT, experience: EXPERIENCE }, skillsDir);
    await ctx.svc.considerRun({ ...base, runId: 'run-2', steps: 13, toolCalls: 16 });
    const [p] = ctx.svc.list('pending');
    expect(p?.kind).toBe('skill_new'); // 前提
    return { ...ctx, proposal: p! };
  }

  it('技能还没建出来 → 不算过期；采纳后落盘的那一版与指纹一致 → 仍不算过期', async () => {
    const skillsDir = join(dir, 'skills');
    const { svc, proposal } = await pendingNew(skillsDir);
    expect(proposal.experience?.skillFingerprint).toBe(sha(DRAFT));
    expect(proposal.experienceStale).toBe(false);

    expect((await svc.decide(proposal.id, true)).ok).toBe(true);

    expect(svc.list('accepted')[0].experienceStale).toBe(false);
  });

  it('采纳之后又有人改了这个技能 → 过期', async () => {
    const skillsDir = join(dir, 'skills');
    const { svc, proposal } = await pendingNew(skillsDir);
    await svc.decide(proposal.id, true);
    writeFileSync(join(skillsDir, 'deploy-runbook', 'SKILL.md'), DRAFT + '\n\n后来补的一句', 'utf-8');

    expect(svc.list('accepted')[0].experienceStale).toBe(true);
  });
});

describe('不知道就不标：没有指纹的存量条目、没有经验条目的提议', () => {
  it('经验条目没有指纹（老提议）→ experienceStale 是 undefined，不是 false', async () => {
    mkdirSync(join(dir, 'evolution'), { recursive: true });
    writeFileSync(join(dir, 'evolution', 'proposals.json'), JSON.stringify([
      { id: 'old-1', kind: 'skill_revision', runId: 'r', skillName: 'alpha', rationale: 'x', content: 'y', experience: { ...EXPERIENCE }, status: 'pending', createdAt: '2026-11-01T00:00:00.000Z' },
      { id: 'old-2', kind: 'skill_revision', runId: 'r', skillName: 'alpha', rationale: 'x', content: 'y', status: 'pending', createdAt: '2026-11-01T00:00:01.000Z' },
      { id: 'old-3', kind: 'profile_update', runId: 'r', rationale: 'x', content: [], experience: { ...EXPERIENCE, skillFingerprint: 'deadbeef' }, status: 'pending', createdAt: '2026-11-01T00:00:02.000Z' },
    ]), 'utf-8');
    const { svc } = make({}, join(dir, 'skills-unused'));

    const byId = Object.fromEntries(svc.list('pending').map(p => [p.id, p]));

    expect(byId['old-1'].experienceStale).toBeUndefined(); // 没指纹 → 不知道
    expect(byId['old-2'].experienceStale).toBeUndefined(); // 没经验条目
    expect(byId['old-3'].experienceStale).toBeUndefined(); // 画像类没有"技能版本"可言
  });
});
