import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { FilesystemSkillRegistry } from '../../skill-runtime/filesystem-registry.js';
import { EvolutionService } from '../evolution-service.js';

/**
 * "证据不支持就不动"留痕（2026-12-25）：任务跑完后的复盘（蒸馏）以前只在"提出改动"时有痕迹——
 * 模型看过轨迹、认为证据不支持改动时什么都不留。事后看一次任务，分不清是"这次没什么可学的"
 * 还是"有问题、但证据不支持改"。现在：只要真的问过模型而结论是不改，就发一条 evolution.no_change。
 * 没问过模型的（任务不够格、名额被未决提议占着）不留痕——那是"没看"，不是"看过不改"。
 */

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'coral-evo-nochange-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

/** reply 是数组时按"第几次问"依次回答（最后一次的回答重复用） */
function make(reply: unknown, skillsDir = join(dir, 'skills')) {
  mkdirSync(skillsDir, { recursive: true });
  const registry = new FilesystemSkillRegistry(skillsDir);
  const replies: unknown[] = Array.isArray(reply) ? reply : [reply];
  let llmCalls = 0;
  const events: Array<{ type: string; payload: any }> = [];
  const svc = new EvolutionService({
    llm: { chat: async () => { llmCalls++; return { content: JSON.stringify(replies[Math.min(llmCalls - 1, replies.length - 1)]) }; } },
    skillsDir, registry,
  }, dir);
  return { svc, registry, skillsDir, events, llmCalls: () => llmCalls };
}
const base = {
  goal: '做一件事', skillsUsed: [] as string[], skillFailures: [] as Array<{ tool: string; errorPreview: string }>,
  gateRejections: 0, subagentFailures: 0, transcriptTail: '...',
};
const withTrace = (events: Array<{ type: string; payload: any }>) => ({
  onEvent: (type: string, payload: Record<string, unknown>) => { events.push({ type, payload }); },
});
const SKILL_MD = '---\nname: my-skill\nversion: 1.0.0\nexecution_mode: llm_only\ndescription: d\n---\n\n旧版内容';

async function revisionRun(svc: EvolutionService, extra: Partial<Parameters<typeof svc.considerRun>[0]> = {}) {
  return svc.considerRun({
    ...base, runId: 'r1', steps: 5, toolCalls: 4, skillsUsed: ['my-skill'],
    skillFailures: [{ tool: 'skill_my-skill', errorPreview: 'SKILL_TIMEOUT' }, { tool: 'skill_my-skill', errorPreview: 'RETRY' }],
    ...extra,
  });
}

describe('问过模型、结论是不改：发一条 evolution.no_change', () => {
  it('技能修订：模型说"不改" → 留痕写明是哪个阶段、哪个技能；不产生提议', async () => {
    const skillsDir = join(dir, 'skills');
    mkdirSync(join(skillsDir, 'my-skill'), { recursive: true });
    writeFileSync(join(skillsDir, 'my-skill', 'SKILL.md'), SKILL_MD, 'utf-8');
    const { svc, events, llmCalls } = make({ rationale: 'skip' }, skillsDir);

    const outcome = await revisionRun(svc, withTrace(events));

    expect(llmCalls()).toBe(1); // 前提：确实问过模型
    expect(svc.list('pending')).toHaveLength(0);
    expect(events.map(e => e.type)).toEqual(['evolution.no_change']);
    expect(events[0].payload).toEqual({ stage: 'skill_revision', outcome: 'skip', note: '', skillName: 'my-skill' });
    expect(outcome).toEqual({ kind: 'no_change', stage: 'skill_revision', outcome: 'skip', note: '', skillName: 'my-skill' });
  });

  it('skip 后面跟着一句话 → 原话留在事件里（截 300 字），只有一个词时不留废话', async () => {
    const skillsDir = join(dir, 'skills');
    mkdirSync(join(skillsDir, 'my-skill'), { recursive: true });
    writeFileSync(join(skillsDir, 'my-skill', 'SKILL.md'), SKILL_MD, 'utf-8');
    const sentence = `skip: 失败来自网络超时，不是技能写法的问题。${'细节'.repeat(200)}`;
    const { svc, events } = make({ rationale: sentence }, skillsDir);

    await revisionRun(svc, withTrace(events));

    expect(events).toHaveLength(1);
    expect(events[0].payload.outcome).toBe('skip');
    expect(events[0].payload.note).toBe(sentence.slice(0, 300));
  });

  it('模型给了稿但没过校验（正文太短）→ 同样留痕，outcome 是 invalid', async () => {
    const skillsDir = join(dir, 'skills');
    mkdirSync(join(skillsDir, 'my-skill'), { recursive: true });
    writeFileSync(join(skillsDir, 'my-skill', 'SKILL.md'), SKILL_MD, 'utf-8');
    const { svc, events } = make({ rationale: '改了超时处理', revisedSkillMd: '太短的稿子' }, skillsDir);

    const outcome = await revisionRun(svc, withTrace(events));

    expect(svc.list('pending')).toHaveLength(0);
    expect(events.map(e => e.payload.outcome)).toEqual(['invalid']);
    expect(events[0].payload).toMatchObject({ stage: 'skill_revision', skillName: 'my-skill' });
    expect((outcome as any).outcome).toBe('invalid');
  });

  it('模型回的不是 JSON → invalid（稿子不可用），不算"证据不支持改"', async () => {
    const skillsDir = join(dir, 'skills');
    mkdirSync(join(skillsDir, 'my-skill'), { recursive: true });
    writeFileSync(join(skillsDir, 'my-skill', 'SKILL.md'), SKILL_MD, 'utf-8');
    // make() 会把回复包成 JSON；这里要一个原样返回的模型
    const registry = new FilesystemSkillRegistry(skillsDir);
    const events: Array<{ type: string; payload: any }> = [];
    const svc = new EvolutionService({ llm: { chat: async () => ({ content: '抱歉，我无法完成这个请求。' }) }, skillsDir, registry }, dir);

    const outcome = await revisionRun(svc, withTrace(events));

    expect(events.map(e => e.payload)).toEqual([{ stage: 'skill_revision', outcome: 'invalid', note: '模型没有给出可用的稿子', skillName: 'my-skill' }]);
    expect(svc.list('pending')).toHaveLength(0);
    expect(outcome).toMatchObject({ kind: 'no_change', outcome: 'invalid' });
  });

  it('新技能 / 画像两个阶段各自留痕，阶段名对得上；新技能阶段说不改后接着问画像阶段（既有行为），两条都留', async () => {
    const newSkill = make([{ rationale: 'skip' }, { insights: [] }]);
    const outcome = await newSkill.svc.considerRun({ ...base, runId: 'r2', steps: 13, toolCalls: 16, ...withTrace(newSkill.events) });
    expect(newSkill.llmCalls()).toBe(2); // 前提：两个阶段都问过
    expect(newSkill.events.map(e => [e.type, e.payload.stage])).toEqual([['evolution.no_change', 'skill_new'], ['evolution.no_change', 'profile_update']]);
    expect(outcome).toEqual({ kind: 'no_change', stage: 'skill_new', outcome: 'skip', note: '' });

    const profile = make({ insights: [] });
    await profile.svc.considerRun({ ...base, runId: 'r3', steps: 9, toolCalls: 6, ...withTrace(profile.events) });
    expect(profile.events.map(e => e.payload)).toEqual([
      { stage: 'profile_update', outcome: 'skip', note: '' },
    ]);
  });

  it('新技能的草案撞了已装的技能名 → invalid，技能名留在事件里', async () => {
    const installed = '---\nname: deploy-runbook\nversion: 1.0.0\ndescription: 部署排查\nexecution_mode: llm_only\n---\n\n# 部署排查\n\n步骤...';
    const skillsDir = join(dir, 'skills');
    mkdirSync(join(skillsDir, 'deploy-runbook'), { recursive: true });
    writeFileSync(join(skillsDir, 'deploy-runbook', 'SKILL.md'), installed, 'utf-8');
    const { svc, registry, events, llmCalls } = make([{ name: 'deploy-runbook', rationale: '可复用', skillMd: installed }, { insights: [] }], skillsDir);
    await registry.reloadAll();
    expect(registry.has('deploy-runbook')).toBe(true); // 前提：这个名字确实已经有人用了

    await svc.considerRun({ ...base, runId: 'second', steps: 13, toolCalls: 16, ...withTrace(events) });

    expect(llmCalls()).toBe(2);
    expect(svc.list('pending')).toHaveLength(0);
    expect(events[0].payload).toEqual({ stage: 'skill_new', outcome: 'invalid', note: '技能名已被占用', skillName: 'deploy-runbook' });
    expect(events[1].payload.stage).toBe('profile_update');
  });
});

describe('没问过模型 / 形成了提议：不留"不动"的痕', () => {
  it('任务不够格（步数不够）→ 不问模型、不留痕', async () => {
    const { svc, events, llmCalls } = make({ rationale: 'skip' });

    const outcome = await svc.considerRun({ ...base, runId: 'r4', steps: 3, toolCalls: 2, ...withTrace(events) });

    expect(llmCalls()).toBe(0);
    expect(events).toEqual([]);
    expect(outcome.kind).toBe('not_asked');
  });

  it('名额被占着（画像提议 24 小时内刚提过）→ 不问模型、不留痕', async () => {
    mkdirSync(join(dir, 'evolution'), { recursive: true });
    writeFileSync(join(dir, 'evolution', 'state.json'), JSON.stringify({ lastProfileProposalAt: Date.now() }), 'utf-8');
    const { svc, events, llmCalls } = make({ insights: [] });

    await svc.considerRun({ ...base, runId: 'r5', steps: 9, toolCalls: 6, ...withTrace(events) });

    expect(llmCalls()).toBe(0);
    expect(events).toEqual([]);
  });

  it('形成了提议 → 只有提议，没有"不动"的事件', async () => {
    const { svc, events } = make({ insights: [{ field: 'interest', value: '机器人学', reason: '多轮追问' }] });

    const outcome = await svc.considerRun({ ...base, runId: 'r6', steps: 9, toolCalls: 6, ...withTrace(events) });

    expect(svc.list('pending')).toHaveLength(1);
    expect(events).toEqual([]);
    expect(outcome.kind).toBe('proposal');
  });

  it('没有留痕出口（旧调用方）→ 照常跑，不报错', async () => {
    const { svc } = make({ insights: [] });
    await expect(svc.considerRun({ ...base, runId: 'r7', steps: 9, toolCalls: 6 })).resolves.toBeTruthy();
    expect(svc.list('pending')).toHaveLength(0);
  });
});
