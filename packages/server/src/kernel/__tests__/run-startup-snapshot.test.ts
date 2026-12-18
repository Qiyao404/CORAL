import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { createHash } from 'crypto';

/**
 * 运行启动快照（2026-12-18）：记下"这一跑用的是哪一版"——
 *  · run.startup_snapshot 事件：模型档案 + 全部已注册技能的总指纹；
 *  · loop.system_prompt 事件：系统提示的哈希；
 *  · 技能被调用时，那条工具调用事件上带该技能的名字、版本号和内容哈希（取调用当时的那一版）。
 * 只追加信息，不改变任何行为。
 */

const tmp = mkdtempSync(join(tmpdir(), 'coral-startup-snapshot-'));
const skillsDir = join(tmp, 'skills');
process.env.DATABASE_PATH = join(tmp, 'snapshot.db');
process.env.RUN_MAX_STEPS = '10';
process.env.RUN_MAX_TOKENS = '1000000';

const { RunEngine } = await import('../run-engine.js');
const { AgentLoop } = await import('../agent-loop.js');
const { RunStore } = await import('../../store/run-store.js');
const { RunEventStore } = await import('../../store/run-event-store.js');
const { CheckpointStore } = await import('../../store/checkpoint-store.js');
const { FilesystemSkillRegistry } = await import('../../skill-runtime/filesystem-registry.js');
const { SkillExecutor } = await import('../../skill-runtime/skill-executor.js');
const { makeSkillTool } = await import('../../tools/skill-tool.js');
const { toolOk } = await import('../../tools/types.js');
const { closeDb } = await import('../../store/index.js');

const put = (rel: string, text: string) => {
  const abs = join(skillsDir, rel);
  mkdirSync(join(abs, '..'), { recursive: true });
  writeFileSync(abs, text);
};
const SKILL = (version: string) => `---\nname: snap-skill\nversion: "${version}"\ndescription: 快照测试用技能\nexecution_mode: llm_only\n---\n\n# snap-skill\n\n正文\n`;
put('snap-skill/SKILL.md', SKILL('1.0.0'));

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
let script: Array<Partial<import('../../providers/types.js').ChatResponse>> = [];
const llm: any = {
  async chat(req: any) {
    const item = script.shift() ?? { content: '默认', stopReason: 'end' };
    return { content: item.content ?? '', toolCalls: item.toolCalls ?? [], usage: { inputTokens: 10, outputTokens: 5 }, stopReason: item.stopReason ?? 'end' };
  },
  async complete() { return { content: '摘要' }; },
};
const todoRound = () => ({ stopReason: 'tool_use' as const, toolCalls: [{ id: 'c1', name: 'todo_write', input: { todos: [{ content: '第一步', status: 'in_progress' }] } }], content: '' });

let engine: RunEngine;
let runStore: RunStore;
let eventStore: RunEventStore;
let checkpoints: CheckpointStore;
let registry: FilesystemSkillRegistry;

beforeAll(async () => {
  registry = new FilesystemSkillRegistry(skillsDir);
  await registry.reloadAll();
  runStore = new RunStore();
  eventStore = new RunEventStore();
  checkpoints = new CheckpointStore();
  engine = new RunEngine({ llm, skillRegistry: registry, skillExecutor: new SkillExecutor(registry), runStore, eventStore, checkpointStore: checkpoints });
});
afterAll(() => {
  closeDb();
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
});

const wait = (ms: number) => new Promise(r => setTimeout(r, ms));
async function waitTerminal(runId: string, timeoutMs = 5000): Promise<void> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const run = runStore.get(runId);
    if (!run || ['completed', 'failed', 'cancelled'].includes(run.status)) return;
    await wait(30);
  }
}
const snapshotOf = (runId: string) => eventStore.listByRun(runId).find(e => e.type === 'run.startup_snapshot')!.payload;

describe('run.startup_snapshot：模型档案 + 技能总指纹', () => {
  it('每个 run 开工时记一条：模型名 / 供应商，以及与注册表一致的总指纹和技能数；排在第一个模型步骤之前', async () => {
    script = [todoRound(), { stopReason: 'end', content: '完成' }];
    const { runId } = engine.startRun({ goal: '记下启动快照' });
    await waitTerminal(runId);
    expect(runStore.get(runId)!.status).toBe('completed'); // 前提：run 正常跑完
    const payload = snapshotOf(runId);
    expect(payload.model).toMatchObject({ model: expect.any(String), provider: expect.any(String) });
    expect(payload.skills).toEqual({ fingerprint: registry.fingerprint(), count: registry.listAll().length });
    expect(payload.skills.count).toBeGreaterThanOrEqual(1);
    const types = eventStore.listByRun(runId).map(e => e.type);
    expect(types.indexOf('run.startup_snapshot')).toBeLessThan(types.indexOf('loop.step_started'));
  });

  it('两次 run 之间改了一个技能 → 两个 run 的总指纹不同；按 run 指定的配置不存在时照实用默认模型（不编一个编号）', async () => {
    script = [{ stopReason: 'end', content: '第一轮' }];
    const a = engine.startRun({ goal: '改之前' });
    await waitTerminal(a.runId);
    const fpA = snapshotOf(a.runId).skills.fingerprint;

    put('snap-skill/SKILL.md', SKILL('1.1.0'));
    await registry.reloadSkill('snap-skill');

    script = [{ stopReason: 'end', content: '第二轮' }];
    const b = engine.startRun({ goal: '改之后', modelProfileId: 'no-such-profile' });
    await waitTerminal(b.runId);
    const payloadB = snapshotOf(b.runId);
    expect(payloadB.skills.fingerprint).not.toBe(fpA);
    expect(payloadB.model.model).toBe(snapshotOf(a.runId).model.model);
    expect(payloadB.model.profileId).toBeUndefined();
  });
});

describe('loop.system_prompt：系统提示的哈希', () => {
  it('每个 run 记一条，哈希 = 第一步 checkpoint 里系统提示的 sha256', async () => {
    script = [todoRound(), { stopReason: 'end', content: '完成' }];
    const { runId } = engine.startRun({ goal: '哈希对得上' });
    await waitTerminal(runId);
    const prompts = eventStore.listByRun(runId).filter(e => e.type === 'loop.system_prompt');
    expect(prompts).toHaveLength(1);
    // 第一个带系统提示的 checkpoint（系统提示随每一步的 checkpoint 走——精确重放靠它）
    const withSystem = checkpoints.listByRun(runId).map(cp => checkpoints.get(runId, cp.seq)).find((s: any) => typeof s?.system === 'string') as any;
    expect(withSystem).toBeTruthy(); // 前提：checkpoint 里确实带着系统提示
    expect(prompts[0].payload.systemPromptHash).toBe(sha(withSystem.system));
  });
});

describe('技能调用事件带版本与内容哈希', () => {
  it('技能工具能报出"调用当时"的那一版（技能热重载之后跟着变）', async () => {
    const executor = new SkillExecutor(registry);
    const tool = makeSkillTool(registry.getByName('snap-skill')!, executor);
    expect(tool.traceInfo!()).toEqual({ skill: { name: 'snap-skill', version: '1.1.0', contentHash: registry.getByName('snap-skill')!.contentHash } });
    put('snap-skill/SKILL.md', SKILL('2.0.0'));
    await registry.reloadSkill('snap-skill');
    expect(tool.traceInfo!()).toEqual({ skill: { name: 'snap-skill', version: '2.0.0', contentHash: registry.getByName('snap-skill')!.contentHash } });
  });

  it('工具调用事件（开始 / 完成 / 失败）上带着这份信息；没有这份信息的工具（内置）事件上不多出字段', async () => {
    const events: Array<{ type: string; payload: any }> = [];
    const traced: any = {
      name: 'skill_trace_demo', description: '演示', inputSchema: { type: 'object' }, source: 'skill', permission: 'auto',
      traceInfo: () => ({ skill: { name: 'trace-demo', version: '3.2.1', contentHash: 'abc' } }),
      invoke: async () => toolOk({ ok: true }),
    };
    const failing: any = {
      ...traced, name: 'skill_trace_fail',
      traceInfo: () => ({ skill: { name: 'trace-fail', version: '0.0.1', contentHash: 'def' } }),
      invoke: async () => { throw new Error('炸了'); },
    };
    script = [{ stopReason: 'tool_use', toolCalls: [{ id: 'a', name: 'skill_trace_demo', input: {} }, { id: 'b', name: 'skill_trace_fail', input: {} }] }, { stopReason: 'end', content: '好了' }];
    await new AgentLoop(llm, {
      runId: 'run-trace', agentId: 'main', goal: '走一遍', tools: [traced, failing],
      budget: { maxSteps: 10, maxTokens: 100000 }, signal: new AbortController().signal,
      onEvent: (e: any) => { events.push(e); },
    } as any).run();
    const skillOf = (type: string) => events.filter(e => e.type === type).map(e => e.payload.skill);
    expect(skillOf('tool.call_started')).toEqual([
      { name: 'trace-demo', version: '3.2.1', contentHash: 'abc' },
      { name: 'trace-fail', version: '0.0.1', contentHash: 'def' },
    ]);
    expect(skillOf('tool.call_completed')).toEqual([{ name: 'trace-demo', version: '3.2.1', contentHash: 'abc' }]);
    expect(skillOf('tool.call_failed')).toEqual([{ name: 'trace-fail', version: '0.0.1', contentHash: 'def' }]);

    script = [todoRound(), { stopReason: 'end', content: '完成' }];
    const { runId } = engine.startRun({ goal: '内置工具' });
    await waitTerminal(runId);
    const builtin = eventStore.listByRun(runId).find(e => e.type === 'tool.call_started')!;
    expect(builtin.payload.tool).toBe('todo_write'); // 前提：这是内置工具的调用
    expect(builtin.payload).not.toHaveProperty('skill');
  });
});
