import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { ChatRequest, ChatResponse } from '../../providers/types.js';
import type { Tool } from '../../tools/types.js';

/**
 * 时间提醒的装配（2026-12-17）：内核里时间提醒是缺省不开的（纯内核的行为不变），
 * 生产路径由 RunEngine 开启——所以"真实 run 的模型确实看得到时间"这件事要在装配层测。
 */

const tmp = mkdtempSync(join(tmpdir(), 'coral-time-wiring-'));
process.env.DATABASE_PATH = join(tmp, 'tc.db');
process.env.RUN_MAX_STEPS = '20';
process.env.RUN_MAX_TOKENS = '1000000';

const { RunEngine } = await import('../run-engine.js');
const { AgentLoop } = await import('../agent-loop.js');
const { TeamService } = await import('../team-service.js');
const { makeSpawnTool, makeTeamSpawnTool } = await import('../../tools/builtin/spawn.js');
const { toolOk, makeToolContext } = await import('../../tools/types.js');
const { RunStore } = await import('../../store/run-store.js');
const { RunEventStore } = await import('../../store/run-event-store.js');
const { CheckpointStore } = await import('../../store/checkpoint-store.js');
const { FilesystemSkillRegistry } = await import('../../skill-runtime/filesystem-registry.js');
const { SkillExecutor } = await import('../../skill-runtime/skill-executor.js');
const { closeDb } = await import('../../store/index.js');

let engine: RunEngine;

beforeAll(async () => {
  const skillsDir = join(tmp, 'skills');
  mkdirSync(skillsDir, { recursive: true });
  const skillRegistry = new FilesystemSkillRegistry(skillsDir);
  await skillRegistry.reloadAll();
  engine = new RunEngine({
    llm: null as any,
    skillRegistry,
    skillExecutor: new SkillExecutor(skillRegistry),
    runStore: new RunStore(),
    eventStore: new RunEventStore(),
    checkpointStore: new CheckpointStore(),
  });
});
afterAll(() => {
  closeDb();
  rmSync(tmp, { recursive: true, force: true });
});

function makeLLM(script: Array<() => Partial<ChatResponse>>) {
  return {
    calls: [] as ChatRequest[],
    async chat(req: ChatRequest): Promise<ChatResponse> {
      this.calls.push({ ...req, messages: req.messages.map(m => ({ ...m })) });
      const r = script[Math.min(this.calls.length - 1, script.length - 1)]();
      return { content: r.content ?? '', toolCalls: r.toolCalls ?? [], usage: { inputTokens: 10, outputTokens: 5 }, stopReason: r.stopReason ?? 'end' };
    },
    async complete(): Promise<{ content: string }> { return { content: 'sum' }; },
  };
}

const NOTE_RE = /^\[system\] Time context: it is now \d{4}-\d{2}-\d{2} \d{2}:\d{2} \((?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), timezone [^)]+\)\.$/;

describe('RunEngine 装配 · 时间提醒', () => {
  it('经 RunEngine 起的 run：第一次请求的最后一条是时间注记（日期 / 时间 / 星期 / 时区），事件落库', async () => {
    const llm = makeLLM([
      () => ({ stopReason: 'tool_use', toolCalls: [{ id: 'c1', name: 'todo_write', input: { todos: [] } }] }),
      () => ({ stopReason: 'end', content: '完成' }),
    ]);
    (engine as any).deps.llm = llm;
    // 钉住时钟（只钉 Date，定时器照常走）：时间注记里的"已用时"按真实时钟算，不钉的话偶尔跨过 1 毫秒（0 → 1），
    // 断言就成了掷硬币——机器忙的时候尤其容易
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-21T09:30:00+08:00'));
    try {
      const { runId } = engine.startRun({ goal: '看看这周有什么安排' });
      for (let i = 0; i < 60; i++) {
        await new Promise(r => setTimeout(r, 200));
        if (['completed', 'failed'].includes((engine as any).deps.runStore.get(runId).status)) break;
      }
      // 前提：run 正常完成，模型至少被调用了一次
      expect((engine as any).deps.runStore.get(runId).status).toBe('completed');
      expect(llm.calls.length).toBeGreaterThanOrEqual(1);

      const first = llm.calls[0].messages;
      const notes = first.filter(m => String(m.content).startsWith('[system] Time context: it is now '));
      expect(notes).toHaveLength(1);
      expect(notes[0].content).toMatch(NOTE_RE);
      // 排在最后：模型调用前看到的最后一条就是它（在目标之后）
      expect(first[first.length - 1].content).toBe(notes[0].content);

      const evs = (engine as any).deps.eventStore.listByRun(runId, 0, 500) as Array<{ type: string; payload: Record<string, any> }>;
      const timeEvents = evs.filter(e => e.type === 'loop.time_context');
      expect(timeEvents).toHaveLength(1);
      expect(timeEvents[0].payload.elapsedMs).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

/** 子循环用的脚本模型：只记录请求，固定回一句话 */
function subLLM(content: string) {
  return {
    calls: [] as ChatRequest[],
    async chat(req: ChatRequest): Promise<ChatResponse> {
      this.calls.push({ ...req, messages: req.messages.map(m => ({ ...m })) });
      return { content, toolCalls: [], usage: { inputTokens: 10, outputTokens: 5 }, stopReason: 'end' };
    },
  };
}
const NOTE_PREFIX = '[system] Time context: it is now ';
const SUB_BUDGET = { defaultSteps: 3, defaultTokens: 5000, maxSteps: 5, maxTokens: 10000 };

describe('派生工具的装配 · 子代理与后台队友同样带时间提醒', () => {
  it('agent_spawn：子循环的第一次请求里带时间注记（排在最后）', async () => {
    const llm = subLLM('子任务答案');
    const tool = makeSpawnTool({ llm, baseTools: [], depth: 0, spawnCounter: { count: 0 }, maxSpawnsPerRun: 8, subBudget: SUB_BUDGET } as any);
    const r = await tool.invoke({ goal: '算一下' }, makeToolContext());
    expect(r.ok).toBe(true);
    // 前提：子循环确实调了一次模型
    expect(llm.calls).toHaveLength(1);
    const msgs = llm.calls[0].messages;
    expect(msgs[msgs.length - 1].content.startsWith(NOTE_PREFIX)).toBe(true);
  });

  it('team_spawn：后台队友的循环同样带', async () => {
    const team = new TeamService('run-tc-team', () => {});
    const mate = subLLM('answer-42');
    const spawn = makeTeamSpawnTool({ llm: mate, baseTools: [], depth: 0, team, subBudget: SUB_BUDGET } as any);
    const wait: Tool = {
      name: 'team_wait', description: 'wait', inputSchema: { type: 'object' }, source: 'builtin', permission: 'auto',
      invoke: async (input: any) => {
        const handles = await team.wait([String(input.agents[0])], 5000);
        const h = handles[0];
        return toolOk({ results: [{ name: h.name, status: h.status, finalContent: h.result?.finalContent ?? '' }] });
      },
    };
    const main = makeLLM([
      () => ({ stopReason: 'tool_use', toolCalls: [{ id: 'c1', name: 'team_spawn', input: { name: 'scout', goal: 'find X' } }] }),
      () => ({ stopReason: 'tool_use', toolCalls: [{ id: 'c2', name: 'team_wait', input: { agents: ['scout'] } }] }),
      () => ({ content: 'final done' }),
    ]);
    // 主循环这里故意不开时间提醒：要确认的是队友那一边（装配点在派生工具里，不在主循环的开关里）
    const r = await new AgentLoop(main as any, {
      runId: 'run-tc-team', agentId: 'main', goal: 'goal', tools: [spawn, wait],
      budget: { maxSteps: 20, maxTokens: 1_000_000 }, signal: new AbortController().signal, onEvent: () => {},
    } as any).run();
    expect(r.status).toBe('completed');
    expect((r.finalContent).length).toBeGreaterThan(0);
    // 前提：队友确实跑了一次模型
    expect(mate.calls).toHaveLength(1);
    const msgs = mate.calls[0].messages;
    expect(msgs[msgs.length - 1].content.startsWith(NOTE_PREFIX)).toBe(true);
  });
});
