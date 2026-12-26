import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { FilesystemSkillRegistry } from '../../skill-runtime/filesystem-registry.js';
import { parseSkillMd } from '../../skill-runtime/skill-resolver.js';
import { EvolutionService } from '../evolution-service.js';
import { listAdoptions, type SkillAdoptionRecord } from '../skill-adoption-store.js';

/**
 * 采纳理由与技能版本绑定（2026-12-25）：以前采纳一份技能提议，留下的只有"旧版备份"，
 * 没有"当时为什么采纳"。提议库有 60 条上限、已裁决的会被淘汰，理由记在那儿留不长。
 * 现在：采纳时可以填一句理由；它跟"采纳后的这一版"（技能名 + 版本号 + 清单哈希 + 旧版本号 + 旧版备份文件名）
 * 一起记进数据目录的 evolution/adoptions.json，翻版本历史时看得到。不写进技能目录——
 * 自进化在技能目录下只写 Markdown（evolution-invariants 的不变量①）。拒绝时填的理由只记在提议上。
 */

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'coral-evo-reason-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const OLD = '---\nname: my-skill\nversion: 1.0.0\nexecution_mode: llm_only\ndescription: d\n---\n\n旧版内容';
const REVISED = '---\nname: my-skill\nversion: 1.1.0\nexecution_mode: llm_only\ndescription: d\n---\n\n新版内容（含超时处理）';
const NEW_SKILL = '---\nname: deploy-runbook\nversion: 2.3.0\ndescription: 部署排查\nexecution_mode: llm_only\n---\n\n# 部署排查\n\n步骤...';

function make(reply: unknown, skillsDir = join(dir, 'skills')) {
  mkdirSync(skillsDir, { recursive: true });
  const registry = new FilesystemSkillRegistry(skillsDir);
  const svc = new EvolutionService({ llm: { chat: async () => ({ content: JSON.stringify(reply) }) }, skillsDir, registry }, dir);
  return { svc, registry, skillsDir };
}
const base = { goal: '做一件事', skillsUsed: [] as string[], skillFailures: [] as Array<{ tool: string; errorPreview: string }>, gateRejections: 0, subagentFailures: 0, transcriptTail: '...' };
const revisionSignals = (runId: string) => ({
  ...base, runId, steps: 9, toolCalls: 8, skillsUsed: ['my-skill'],
  skillFailures: [{ tool: 'skill_my-skill', errorPreview: 'SKILL_TIMEOUT' }, { tool: 'skill_my-skill', errorPreview: 'RETRY' }],
});

async function pendingRevision(reply: unknown) {
  const skillsDir = join(dir, 'skills');
  mkdirSync(join(skillsDir, 'my-skill'), { recursive: true });
  writeFileSync(join(skillsDir, 'my-skill', 'SKILL.md'), OLD, 'utf-8');
  const ctx = make(reply, skillsDir);
  await ctx.registry.reloadAll();
  await ctx.svc.considerRun(revisionSignals('run-1'));
  const [p] = ctx.svc.list('pending');
  expect(p?.kind).toBe('skill_revision'); // 前提：确实有一份待裁决的修订
  return { ...ctx, proposal: p! };
}
const readRecord = (name: string): SkillAdoptionRecord => {
  const [record] = listAdoptions(dir, name);
  expect(record, '前提：这个技能有一条采纳记录').toBeTruthy();
  return record!;
};
/** 技能的 .history/ 里不该出现非 Markdown 文件 */
const nonMarkdownInHistory = (skillsDir: string, name: string): string[] =>
  readdirSync(join(skillsDir, name, '.history')).filter(f => !f.endsWith('.md'));

describe('采纳技能提议：理由随这一版技能一起存', () => {
  it('修订 + 填了理由 → 提议上记着理由；数据目录里多一条采纳记录（版本号 / 清单哈希 / 旧版本号 / 旧版备份文件名）', async () => {
    const { svc, skillsDir, proposal } = await pendingRevision({ rationale: '修复超时', revisedSkillMd: REVISED });

    const r = await svc.decide(proposal.id, true, { reason: '两次超时都出在同一步，改法对得上' });

    expect(r.ok).toBe(true);
    expect(svc.list('accepted')[0].decisionReason).toBe('两次超时都出在同一步，改法对得上');
    expect(listAdoptions(dir, 'my-skill')).toHaveLength(1);
    const record = readRecord('my-skill');
    const backup = readdirSync(join(skillsDir, 'my-skill', '.history')).find(f => f.endsWith('.md'))!;
    expect(backup).toBeTruthy(); // 前提：旧版确实备份了（记录要指向它）
    expect(record).toMatchObject({
      skillName: 'my-skill', kind: 'skill_revision', proposalId: proposal.id, runId: 'run-1', reason: '两次超时都出在同一步，改法对得上',
      version: '1.1.0', previousVersion: '1.0.0', backupFile: backup,
    });
    expect(record.contentHash).toMatch(/^[0-9a-f]{64}$/);
    expect(new Date(record.decidedAt).toString()).not.toBe('Invalid Date');
  });

  it('记录里的哈希就是采纳后这一版的哈希', async () => {
    const { svc, skillsDir, proposal } = await pendingRevision({ rationale: '修复超时', revisedSkillMd: REVISED });
    await svc.decide(proposal.id, true, { reason: '看看哈希' });

    const applied = parseSkillMd(join(skillsDir, 'my-skill'))!;
    expect(readRecord('my-skill').contentHash).toBe(applied.contentHash);
    expect(applied.version).toBe('1.1.0');
  });

  it('没填理由 → 照样留一条采纳记录（理由为空）；提议上不凭空多出字段', async () => {
    const { svc, proposal } = await pendingRevision({ rationale: '修复超时', revisedSkillMd: REVISED });

    expect((await svc.decide(proposal.id, true)).ok).toBe(true);

    expect(svc.list('accepted')[0]).not.toHaveProperty('decisionReason');
    expect(readRecord('my-skill').reason).toBe('');
  });

  it('理由超长 → 截到 500 字；两头空白去掉', async () => {
    const { svc, proposal } = await pendingRevision({ rationale: '修复超时', revisedSkillMd: REVISED });
    await svc.decide(proposal.id, true, { reason: `  ${'长'.repeat(600)}  ` });
    const record = readRecord('my-skill');
    expect(record.reason).toBe('长'.repeat(500)); // 先去掉两头空白，再截到 500
    expect(svc.list('accepted')[0].decisionReason).toBe(record.reason);
  });

  it('采纳新技能 → 记录是 skill_new：没有旧版本号、没有旧版备份', async () => {
    const { svc, skillsDir } = make({ name: 'deploy-runbook', rationale: '可复用', skillMd: NEW_SKILL });
    await svc.considerRun({ ...base, runId: 'run-2', steps: 13, toolCalls: 16 });
    const [proposal] = svc.list('pending');

    expect((await svc.decide(proposal.id, true, { reason: '这套排查顺序这周用了三次' })).ok).toBe(true);

    expect(readRecord('deploy-runbook')).toMatchObject({
      skillName: 'deploy-runbook', kind: 'skill_new', version: '2.3.0', previousVersion: null, backupFile: null, reason: '这套排查顺序这周用了三次',
    });
    expect(existsSync(join(skillsDir, 'deploy-runbook', '.history'))).toBe(false);
  });

  it('采纳记录不进技能目录：技能的 .history/ 里只有版本备份，记录在数据目录里', async () => {
    const { svc, skillsDir, proposal } = await pendingRevision({ rationale: '修复超时', revisedSkillMd: REVISED });
    await svc.decide(proposal.id, true, { reason: '翻历史时能看到' });

    expect(readdirSync(join(skillsDir, 'my-skill', '.history')).filter(f => f.endsWith('.md'))).toHaveLength(1);
    expect(nonMarkdownInHistory(skillsDir, 'my-skill')).toEqual([]);
    expect(svc.listAdoptions('my-skill').map(a => [a.reason, a.version])).toEqual([['翻历史时能看到', '1.1.0']]);
  });

  it('记录留着，不随提议库的 60 条上限被淘汰', async () => {
    const { svc, proposal } = await pendingRevision({ rationale: '修复超时', revisedSkillMd: REVISED });
    await svc.decide(proposal.id, true, { reason: '这条理由要活得比提议久' });
    expect(listAdoptions(dir)).toHaveLength(1);
    // 提议库被清空（等价于已裁决的提议被上限淘汰）
    writeFileSync(join(dir, 'evolution', 'proposals.json'), '[]', 'utf-8');

    expect(listAdoptions(dir, 'my-skill').map(a => a.reason)).toEqual(['这条理由要活得比提议久']);
  });

  it('同一技能再采纳一次 → 两条都在，新的在前；各指向自己那一版', async () => {
    const { svc, skillsDir, proposal } = await pendingRevision({ rationale: '修复超时', revisedSkillMd: REVISED });
    await svc.decide(proposal.id, true, { reason: '第一次' });

    // 第二份修订：当前版是 1.1.0，再改一版
    const again = make({ rationale: '再修一处', revisedSkillMd: REVISED.replace('1.1.0', '1.2.0') }, skillsDir);
    await again.registry.reloadAll();
    await again.svc.considerRun(revisionSignals('run-9'));
    const second = again.svc.list('pending')[0];
    expect(second).toBeTruthy(); // 前提：第二份修订立起来了
    expect((await again.svc.decide(second.id, true, { reason: '第二次' })).ok).toBe(true);

    const rows = listAdoptions(dir, 'my-skill').map(a => [a.reason, a.previousVersion, a.version]);
    expect(rows).toHaveLength(2);
    expect(rows).toContainEqual(['第二次', '1.1.0', '1.2.0']);
    expect(rows).toContainEqual(['第一次', '1.0.0', '1.1.0']);
  });

  it('采纳记录写不进去（adoptions.json 被占成了目录）→ 技能照常采纳，不报错', async () => {
    const { svc, skillsDir, proposal } = await (async () => {
      const ctx = make({ name: 'fresh-skill', rationale: '可复用', skillMd: NEW_SKILL.replace('deploy-runbook', 'fresh-skill') });
      await ctx.svc.considerRun({ ...base, runId: 'run-3', steps: 13, toolCalls: 16 });
      return { ...ctx, proposal: ctx.svc.list('pending')[0] };
    })();
    mkdirSync(join(dir, 'evolution', 'adoptions.json')); // 提议库是旁边的另一个文件，不受影响

    const r = await svc.decide(proposal.id, true, { reason: '写不进去也别拦着采纳' });

    expect(r.ok).toBe(true);
    expect(existsSync(join(skillsDir, 'fresh-skill', 'SKILL.md'))).toBe(true);
    expect(svc.list('accepted')[0].decisionReason).toBe('写不进去也别拦着采纳');
    expect(listAdoptions(dir)).toEqual([]);
  });
});

describe('拒绝与存量：不凭空多出东西', () => {
  it('拒绝时填的理由只记在提议上：不写采纳记录，技能目录里不多文件', async () => {
    const { svc, skillsDir, proposal } = await pendingRevision({ rationale: '修复超时', revisedSkillMd: REVISED });
    const before = readdirSync(join(skillsDir, 'my-skill')); // 此时还没有 .history（它是采纳时才建的）

    expect((await svc.decide(proposal.id, false, { reason: '证据只有一次超时，不够' })).ok).toBe(true);

    expect(svc.list('rejected')[0].decisionReason).toBe('证据只有一次超时，不够');
    expect(listAdoptions(dir)).toEqual([]);
    expect(readdirSync(join(skillsDir, 'my-skill'))).toEqual(before);
    expect(readFileSync(join(skillsDir, 'my-skill', 'SKILL.md'), 'utf-8')).toBe(OLD);
  });

  it('数据目录里还没有采纳记录（老安装）→ 空数组，不报错', () => {
    expect(listAdoptions(join(dir, 'no-such-dir'), 'plain')).toEqual([]);
  });

  it('adoptions.json 坏了 / 里面混着不像记录的条目 → 坏文件当空，坏条目跳过', () => {
    mkdirSync(join(dir, 'evolution'), { recursive: true });
    writeFileSync(join(dir, 'evolution', 'adoptions.json'), '{ 坏掉的', 'utf-8');
    expect(listAdoptions(dir)).toEqual([]);

    writeFileSync(join(dir, 'evolution', 'adoptions.json'), JSON.stringify([
      { skillName: 'keep', kind: 'skill_new', proposalId: 'p', runId: 'r', decidedAt: '2026-12-25T00:00:00.000Z', reason: '留', version: '1.0.0', contentHash: 'h', previousVersion: null, backupFile: null },
      { 别的东西: true }, '字符串', null,
    ]), 'utf-8');
    expect(listAdoptions(dir).map(a => a.skillName)).toEqual(['keep']);
    expect(listAdoptions(dir, 'other')).toEqual([]);
  });
});
