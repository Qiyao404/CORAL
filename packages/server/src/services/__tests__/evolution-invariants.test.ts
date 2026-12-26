import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, readdirSync } from 'fs';
import { join, relative } from 'path';
import { tmpdir } from 'os';
import { createHash } from 'crypto';
import { EvolutionService } from '../evolution-service.js';
import { FilesystemSkillRegistry } from '../../skill-runtime/filesystem-registry.js';
import { MemoryService } from '../memory-service.js';

/**
 * 自进化的两条不变量（2026-12-03）：
 *  ① 只改"策略数据"——采纳任何提议，磁盘上被改动的只能是 SKILL.md、记忆文件、它们的 .history
 *     备份和提议库本身；永远不写可执行代码、不碰其他目录。（2026-12-25 起多了数据目录里的采纳记录
 *     evolution/adoptions.json——采纳理由 + 采纳后是哪一版；同样是数据文件，不进技能目录）
 *  ② 提议库到上限时不静默丢掉人还没看过的提议——先淘汰已裁决的；全是待处理就拒收新的。
 */

let root: string;
let skillsDir: string;
let memoryDir: string;
let dataDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'coral-evo-invariants-'));
  skillsDir = join(root, 'skills');
  memoryDir = join(root, 'memory');
  dataDir = join(root, 'data');
  for (const d of [skillsDir, memoryDir, dataDir]) mkdirSync(d, { recursive: true });
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const skillMd = (name: string, body: string) =>
  ['---', `name: ${name}`, 'version: "1.0.0"', `description: "测试技能 ${name}"`, 'execution_mode: llm_only', '---', '', `# ${name}`, '', body].join('\n');

function scriptedLLM(responses: string[]) {
  const prompts: string[] = [];
  let i = 0;
  return {
    prompts,
    async chat(req: any) {
      prompts.push(String(req.messages[req.messages.length - 1].content));
      const r = responses[Math.min(i, responses.length - 1)];
      i++;
      return { content: r };
    },
  };
}

async function newService(llm: any) {
  const registry = new FilesystemSkillRegistry(skillsDir);
  await registry.reloadAll();
  return new EvolutionService({ llm, skillsDir, registry, memoryDir }, dataDir);
}

/** 目录快照：文件 → 内容哈希 */
function snapshot(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const abs = join(d, e.name);
      const rel = relative(dir, abs).split('\\').join('/');
      if (e.isDirectory()) walk(abs);
      else out.set(rel, createHash('sha1').update(readFileSync(abs)).digest('hex'));
    }
  };
  walk(dir);
  return out;
}
function changedPaths(before: Map<string, string>, after: Map<string, string>): string[] {
  const names = new Set([...before.keys(), ...after.keys()]);
  return [...names].filter((n) => before.get(n) !== after.get(n)).sort();
}

describe('不变量①：自进化只改策略数据', () => {
  it('采纳技能修订 / 新技能 / 记忆改写三类提议后，磁盘改动只落在允许的位置', async () => {
    mkdirSync(join(skillsDir, 'demo-skill'));
    writeFileSync(join(skillsDir, 'demo-skill', 'SKILL.md'), skillMd('demo-skill', '原来的正文'), 'utf-8');
    writeFileSync(join(memoryDir, 'note.md'), '# 记忆\n- 原有的一条\n- 原有的第二条\n- 原有的第三条', 'utf-8');
    writeFileSync(join(memoryDir, 'untouched.md'), '# 不该被动\n- 内容', 'utf-8');
    // 放几个"诱饵"：这些位置一旦被改动，测试必须失败
    mkdirSync(join(root, 'guards'), { recursive: true });
    writeFileSync(join(root, 'guards', 'rule.md'), '守卫规则', 'utf-8');
    writeFileSync(join(skillsDir, 'demo-skill', 'reference.md'), '参考资料', 'utf-8');

    const revision = JSON.stringify({
      rationale: '修正边界条件',
      revisedSkillMd: skillMd('demo-skill', '修订后的正文'),
      experience: { cue: '场景', lesson: '教训', evidence: '依据', confidence: 0.6 },
    });
    const fresh = JSON.stringify({
      name: 'new-skill',
      rationale: '值得沉淀',
      skillMd: skillMd('new-skill', '新技能正文'),
      experience: { cue: '场景', lesson: '做法', evidence: '依据', confidence: 0.7 },
    });
    const svc = await newService(scriptedLLM([revision, fresh]));

    const before = snapshot(root);

    // ① 技能修订：用过技能 + 负信号 ≥2
    await svc.considerRun({
      runId: 'run-a', goal: '任务甲', steps: 10, toolCalls: 5,
      skillsUsed: ['demo-skill'],
      skillFailures: [{ tool: 'skill_demo-skill', errorPreview: '第一次出错' }, { tool: 'skill_demo-skill', errorPreview: '第二次出错' }],
      gateRejections: 0, subagentFailures: 0, transcriptTail: '……',
    });
    const revisionProposal = svc.list('pending').find((p) => p.kind === 'skill_revision')!;
    expect(revisionProposal).toBeDefined();
    expect(await svc.decide(revisionProposal.id, true)).toMatchObject({ ok: true });

    // ② 新技能：复杂任务
    await svc.considerRun({
      runId: 'run-b', goal: '任务乙', steps: 12, toolCalls: 15,
      skillsUsed: [], skillFailures: [], gateRejections: 0, subagentFailures: 0, transcriptTail: '……',
    });
    const newProposal = svc.list('pending').find((p) => p.kind === 'skill_new')!;
    expect(newProposal).toBeDefined();
    expect(await svc.decide(newProposal.id, true)).toMatchObject({ ok: true });

    // ③ 记忆改写：只修正一两处，其余原样
    const rewritten = svc.proposeMemoryRewrite({
      file: 'note.md',
      current: '# 记忆\n- 原有的一条\n- 原有的第二条\n- 原有的第三条',
      proposed: '# 记忆\n- 原有的一条（已更正）\n- 原有的第二条\n- 原有的第三条',
      evidence: '历史轨迹显示',
      rationale: '与轨迹矛盾',
    });
    expect(rewritten).not.toBeNull();
    expect(await svc.decide(rewritten!.id, true)).toMatchObject({ ok: true });

    // ④ 拒绝一条：除提议库外什么都不该动
    const rejected = svc.proposeMemoryRewrite({ file: 'untouched.md', current: 'x', proposed: '改写稿', evidence: 'e', rationale: 'r' })!;
    expect(await svc.decide(rejected.id, false)).toMatchObject({ ok: true });

    // 前提断言：该改的确实改了（防止"什么都没发生"的假通过）
    expect(readFileSync(join(skillsDir, 'demo-skill', 'SKILL.md'), 'utf-8')).toContain('修订后的正文');
    expect(readFileSync(join(skillsDir, 'new-skill', 'SKILL.md'), 'utf-8')).toContain('新技能正文');
    expect(readFileSync(join(memoryDir, 'note.md'), 'utf-8')).toContain('原有的一条（已更正）');

    const changed = changedPaths(before, snapshot(root));
    // 前提：采纳记录确实写了（下面放行它的那一行不是空放）
    const adoptions = JSON.parse(readFileSync(join(dataDir, 'evolution', 'adoptions.json'), 'utf-8'));
    expect(adoptions.filter((a: any) => typeof a.reason === 'string')).toHaveLength(2);
    const allowed = [
      /^skills\/demo-skill\/SKILL\.md$/,
      /^skills\/demo-skill\/\.history\/[^/]+\.md$/,
      /^skills\/new-skill\/SKILL\.md$/,
      /^memory\/note\.md$/,
      /^memory\/\.history\/[^/]+--note\.md$/,
      /^data\/evolution\/proposals\.json$/,
      // 采纳记录（为什么采纳某一版）：数据文件，不在技能目录里
      /^data\/evolution\/adoptions\.json$/,
    ];
    const illegal = changed.filter((p) => !allowed.some((re) => re.test(p)));
    expect(illegal, '自进化写到了允许范围之外').toEqual([]);
    // 一条都没写可执行代码：skills 与 memory 下只有 Markdown
    const written = changed.filter((p) => p.startsWith('skills/') || p.startsWith('memory/'));
    expect(written.length).toBeGreaterThan(0);
    expect(written.filter((p) => !p.endsWith('.md'))).toEqual([]);
  });

  it('修订与新技能的提示词里写明：保留适用前提，不得泛化', async () => {
    mkdirSync(join(skillsDir, 'demo-skill'));
    writeFileSync(join(skillsDir, 'demo-skill', 'SKILL.md'), skillMd('demo-skill', '正文'), 'utf-8');
    const llm = scriptedLLM([
      JSON.stringify({ rationale: 'skip' }),
      JSON.stringify({ rationale: 'skip' }),
    ]);
    const svc = await newService(llm);
    await svc.considerRun({
      runId: 'run-a', goal: 'g', steps: 10, toolCalls: 5, skillsUsed: ['demo-skill'],
      skillFailures: [{ tool: 'skill_demo-skill', errorPreview: 'a' }, { tool: 'skill_demo-skill', errorPreview: 'b' }],
      gateRejections: 0, subagentFailures: 0, transcriptTail: 't',
    });
    await svc.considerRun({
      runId: 'run-b', goal: 'g', steps: 12, toolCalls: 15, skillsUsed: [], skillFailures: [], gateRejections: 0, subagentFailures: 0, transcriptTail: 't',
    });
    expect(llm.prompts.length).toBeGreaterThan(1);
    const revisionPrompt = llm.prompts.find((p) => p.includes('Draft a REVISED version'));
    const newSkillPrompt = llm.prompts.find((p) => p.includes('worth persisting as a reusable skill'));
    expect(revisionPrompt, '没有发出技能修订的提示词').toBeDefined();
    expect(newSkillPrompt, '没有发出新技能的提示词').toBeDefined();
    expect(revisionPrompt).toContain("Keep the skill's applicability preconditions explicit");
    expect(newSkillPrompt).toContain("Keep the skill's applicability preconditions explicit");
  });
});

describe('不变量②：提议库到上限时不丢待处理的提议', () => {
  const seed = (i: number, status: 'pending' | 'accepted' | 'rejected') => ({
    id: `seed-${String(i).padStart(3, '0')}`,
    kind: 'memory_rewrite',
    runId: 'r',
    skillName: `file-${i}.md`,
    rationale: 'x',
    content: 'c',
    status,
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
  });
  const seedStore = (rows: Array<ReturnType<typeof seed>>) => {
    mkdirSync(join(dataDir, 'evolution'), { recursive: true });
    writeFileSync(join(dataDir, 'evolution', 'proposals.json'), JSON.stringify(rows), 'utf-8');
  };

  it('库里有已裁决的旧提议：先淘汰它们，待处理的一条不丢', async () => {
    seedStore([
      ...Array.from({ length: 40 }, (_, i) => seed(i, 'pending')),
      ...Array.from({ length: 20 }, (_, i) => seed(100 + i, 'accepted')),
    ]);
    const svc = await newService(scriptedLLM([]));
    const p = svc.proposeMemoryRewrite({ file: 'new.md', current: 'a', proposed: 'b', evidence: 'e', rationale: 'r' });
    expect(p).not.toBeNull();
    expect(svc.list('pending')).toHaveLength(41);
    expect(svc.list('accepted')).toHaveLength(19);
    expect(svc.list().length).toBeLessThanOrEqual(60);
    const persisted = JSON.parse(readFileSync(join(dataDir, 'evolution', 'proposals.json'), 'utf-8'));
    expect(persisted.filter((x: any) => x.status === 'pending')).toHaveLength(41);
  });

  it('库里全是待处理：拒收新提议（刹车），不静默丢掉人还没看过的', async () => {
    seedStore(Array.from({ length: 60 }, (_, i) => seed(i, 'pending')));
    const svc = await newService(scriptedLLM([]));
    const p = svc.proposeMemoryRewrite({ file: 'new.md', current: 'a', proposed: 'b', evidence: 'e', rationale: 'r' });
    expect(p).toBeNull();
    expect(svc.list('pending')).toHaveLength(60);
    expect(svc.list().some((x) => x.skillName === 'new.md')).toBe(false);
    expect(svc.list().some((x) => x.id === 'seed-000')).toBe(true);
  });
});

describe('采纳技能修订：修订稿把效果声明弄丢的，不落地', () => {
  // 背景（2026-12-20）：联网搜索技能的一份修订提议被采纳后，清单里的 brings_external_content 整行没了。
  // 修订稿是模型照提示词整份重写的清单——提示词没要求保留这一行，它就丢了；采纳时界面上看不出任何异常。
  const CURRENT = ['---', 'name: demo-skill', 'version: "1.0.0"', 'description: "测试技能 demo-skill"', 'execution_mode: llm_only', 'brings_external_content: true', '---', '', '# demo-skill', '', '原来的正文'].join('\n');

  /** 现有技能带着声明；让（替身）模型起草一份清单里没有这一行的修订稿，停在"待裁决" */
  async function pendingRevision(revisedBody = '修订后的正文', revisedExtra = '') {
    mkdirSync(join(skillsDir, 'demo-skill'));
    writeFileSync(join(skillsDir, 'demo-skill', 'SKILL.md'), CURRENT, 'utf-8');
    const revised = ['---', 'name: demo-skill', 'version: "1.0.0"', `description: "测试技能 demo-skill"`, 'execution_mode: llm_only', revisedExtra + '---', '', '# demo-skill', '', revisedBody].join('\n');
    const revision = JSON.stringify({ rationale: '修正边界条件', revisedSkillMd: revised, experience: { cue: '场景', lesson: '教训', evidence: '依据', confidence: 0.6 } });
    const svc = await newService(scriptedLLM([revision]));
    await svc.considerRun({
      runId: 'run-x', goal: '任务', steps: 10, toolCalls: 5,
      skillsUsed: ['demo-skill'],
      skillFailures: [{ tool: 'skill_demo-skill', errorPreview: '第一次出错' }, { tool: 'skill_demo-skill', errorPreview: '第二次出错' }],
      gateRejections: 0, subagentFailures: 0, transcriptTail: '……',
    });
    const p = svc.list('pending').find(q => q.kind === 'skill_revision')!;
    expect(p, '前提：修订提议已生成、待裁决').toBeDefined();
    return { svc, p };
  }

  it('前提：这份修订稿确实丢了那一行（否则下面的用例是空转）', async () => {
    const { p } = await pendingRevision();
    expect(String(p.content)).toContain('修订后的正文');
    expect(String(p.content)).not.toContain('brings_external_content');
  });

  it('接受这样的修订稿 → 不落盘（技能目录里一个文件都没变），提议留在待裁决里，回话说清是哪一行', async () => {
    const { svc, p } = await pendingRevision();
    const before = snapshot(skillsDir);

    const r = await svc.decide(p.id, true);

    expect(r.ok).toBe(false);
    expect(r.message).toContain('brings_external_content');
    expect(changedPaths(before, snapshot(skillsDir))).toEqual([]);
    // 不作废：提议卡随"待裁决"列表清空而整体消失，直接作废的话拒绝的原因就看不到了——留在列表里等用户拒绝
    expect(svc.list('pending').some(x => x.id === p.id)).toBe(true);
    expect(svc.list('rejected').some(x => x.id === p.id)).toBe(false);
    // 用户照常可以拒绝它归档
    expect(await svc.decide(p.id, false)).toMatchObject({ ok: true });
    expect(svc.list('pending')).toEqual([]);
  });

  it('修订稿保留了那一行 → 照常落地', async () => {
    const { svc, p } = await pendingRevision('修订后的正文', 'brings_external_content: true\n');
    expect(await svc.decide(p.id, true)).toMatchObject({ ok: true });
    const saved = readFileSync(join(skillsDir, 'demo-skill', 'SKILL.md'), 'utf-8');
    expect(saved).toContain('修订后的正文');
    expect(saved).toContain('brings_external_content: true');
  });

  it('明确允许（allowEffectDrop: true）→ 落地，声明按修订稿走', async () => {
    const { svc, p } = await pendingRevision();
    expect(await svc.decide(p.id, true, { allowEffectDrop: true })).toMatchObject({ ok: true });
    expect(readFileSync(join(skillsDir, 'demo-skill', 'SKILL.md'), 'utf-8')).toContain('修订后的正文');
  });
});
