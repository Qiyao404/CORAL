import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'node:path';
import type { ChatRequest, Tool } from '../../types/index.js';

/**
 * 运行中补充的内容落库（2026-12-25）：以前用户在任务执行中补充的话只在内存的邮箱里，事件里只有字数；
 * 进程一重启、或任务被取消，这些话就没了，事后查不到用户到底说过什么。
 * 现在：收下时正文进事件（带编号）；送达模型时回一个带同一编号的回执；任务收尾、服务重启收尸时，
 * 收下了却没送达的，如实发一条 run.user_input_undelivered（列编号 / 字数 / 时间；正文去收下的那条事件里取）。
 */

const tmp = mkdtempSync(join(tmpdir(), 'coral-ui-persist-'));
process.env.DATABASE_PATH = join(tmp, 'ui.db');
process.env.RUN_MAX_STEPS = '20';
process.env.RUN_MAX_TOKENS = '1000000';

const { RunEngine } = await import('../run-engine.js');
const { RunStore, newRunId } = await import('../../store/run-store.js');
const { RunEventStore } = await import('../../store/run-event-store.js');
const { CheckpointStore } = await import('../../store/checkpoint-store.js');
const { FilesystemSkillRegistry } = await import('../../skill-runtime/filesystem-registry.js');
const { SkillExecutor } = await import('../../skill-runtime/skill-executor.js');
const { closeDb } = await import('../../store/index.js');

type Engine = InstanceType<typeof RunEngine>;
let skillRegistry: InstanceType<typeof FilesystemSkillRegistry>;
let skillExecutor: InstanceType<typeof SkillExecutor>;
beforeAll(async () => {
  const skillsDir = join(tmp, 'skills');
  mkdirSync(skillsDir, { recursive: true });
  skillRegistry = new FilesystemSkillRegistry(skillsDir);
  await skillRegistry.reloadAll();
  skillExecutor = new SkillExecutor(skillRegistry);
});
afterAll(() => {
  closeDb();
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
});

function makeEngine(route: (req: ChatRequest, n: number) => any, extraTools: Tool[] = []) {
  let n = 0;
  const runStore = new RunStore();
  const eventStore = new RunEventStore();
  const engine = new RunEngine({
    llm: {
      async chat(req: ChatRequest): Promise<any> {
        const r = route(req, n++) ?? {};
        return { content: r.content ?? '', toolCalls: r.toolCalls ?? [], usage: r.usage ?? { inputTokens: 10, outputTokens: 5 }, stopReason: r.stopReason ?? (r.toolCalls?.length ? 'tool_use' : 'end') };
      },
      async complete() { return { content: 'ok' }; },
      isDemoMode: () => false,
    } as any,
    skillRegistry, skillExecutor,
    runStore, eventStore, checkpointStore: new CheckpointStore(),
    mcpTools: () => extraTools,
  });
  return { engine, runStore, eventStore, calls: [] as ChatRequest[] };
}
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
async function waitTerminal(runStore: RunStore, runId: string): Promise<string> {
  for (let i = 0; i < 100; i++) {
    await sleep(50);
    const st = runStore.get(runId)!.status;
    if (['completed', 'failed', 'cancelled'].includes(st)) { await sleep(80); return st; }
  }
  throw new Error('等不到终态');
}
const eventsOf = (eventStore: RunEventStore, runId: string, type: string) => eventStore.listByRun(runId, 0, 500).filter(e => e.type === type).map(e => (e.payload ?? {}) as any);
const todoCall = { stopReason: 'tool_use', toolCalls: [{ id: 'c1', name: 'todo_write', input: { todos: [] } }] };

describe('收下 → 送达：正文进事件、回执带同一个编号', () => {
  it('收下的事件有编号与正文；送达的事件回同一个编号；正常跑完没有"没送达"', async () => {
    const { engine, runStore, eventStore } = makeEngine(req => (req.messages.length > 2 ? { stopReason: 'end', content: '完成' } : todoCall));
    const TEXT = '范围改为 B 方向';
    const { runId } = engine.startRun({ goal: '做 A' });
    const inj = engine.injectUserInput(runId, TEXT);
    expect(inj.ok).toBe(true);
    expect(inj.queued).toBe(1);
    expect(await waitTerminal(runStore, runId)).toBe('completed');

    const received = eventsOf(eventStore, runId, 'run.user_input_received');
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ content: TEXT, chars: TEXT.length, queued: 1 });
    expect(received[0].inputId).toMatch(/^ui_/);
    expect(inj.inputId).toBe(received[0].inputId);
    const injected = eventsOf(eventStore, runId, 'run.user_input_injected');
    // 前提：模型确实收到了这条补充（请求里有它）
    expect(injected.map(e => e.inputId)).toEqual([received[0].inputId]);
    expect(eventsOf(eventStore, runId, 'run.user_input_undelivered')).toEqual([]);
  });
});

describe('收下了却没送达：任务收尾时如实列出来', () => {
  it('任务在补充送达前被取消 → run.user_input_undelivered 列出编号 / 字数 / 时间，不带正文；正文在收下的事件里', async () => {
    let engine!: Engine;
    let runId = '';
    const FIRST = '等一下，先别写文件';
    const SECOND = '还有，范围改成 C';
    const extraTools: Tool[] = [{
      name: 'cancel_now', description: '触发取消', inputSchema: { type: 'object' }, source: 'builtin', permission: 'auto',
      invoke: async () => {
        // 工具执行期间：用户补充到达，紧接着任务被取消——补充来不及送达
        expect(engine.injectUserInput(runId, FIRST).ok).toBe(true);
        expect(engine.injectUserInput(runId, SECOND).ok).toBe(true);
        engine.cancelRun(runId);
        return { ok: true, data: {} };
      },
    }];
    let n = 0;
    const made = makeEngine(() => (n++ === 0 ? { toolCalls: [{ id: 'c9', name: 'cancel_now', input: {} }] } : { stopReason: 'end', content: '不该到这里' }), extraTools);
    engine = made.engine;
    ({ runId } = engine.startRun({ goal: '做 B' }));
    expect(await waitTerminal(made.runStore, runId)).toBe('cancelled');

    const undelivered = eventsOf(made.eventStore, runId, 'run.user_input_undelivered');
    expect(undelivered).toHaveLength(1);
    const received = eventsOf(made.eventStore, runId, 'run.user_input_received');
    expect(received.map(e => e.content)).toEqual([FIRST, SECOND]);
    expect(undelivered[0].inputs.map((i: any) => i.inputId)).toEqual(received.map(e => e.inputId));
    expect(undelivered[0].inputs.map((i: any) => i.chars)).toEqual([FIRST.length, SECOND.length]);
    expect(undelivered[0].inputs.every((i: any) => typeof i.queuedAt === 'number')).toBe(true);
    // 列表里不带正文（正文去收下的事件里取）；模型确实没收到
    expect(JSON.stringify(undelivered)).not.toContain('先别写文件');
    expect(eventsOf(made.eventStore, runId, 'run.user_input_injected')).toEqual([]);
  });
});

describe('服务重启之后：从事件里把没送达的找出来', () => {
  it('收尸时：上个进程收下、没送达的补充 → 发一条 run.user_input_undelivered；送达过的不列；没有补充的不发；日志不出现正文', async () => {
    const { engine, runStore, eventStore } = makeEngine(() => ({}));
    const put = (runId: string, seq: number, type: string, payload: Record<string, unknown>) =>
      eventStore.insert({ runId, seq, type, agentId: 'main', payload: { runId, ...payload } } as any);
    const a = newRunId();
    runStore.insert({ id: a, goal: '重启前在跑', mode: 'free' });
    runStore.update(a, { status: 'running' });
    put(a, 1, 'run.started', {});
    put(a, 2, 'run.user_input_received', { inputId: 'ui_x1', chars: 10, queuedAt: 1, queued: 1, content: '第一条' });
    put(a, 3, 'run.user_input_received', { inputId: 'ui_x2', chars: 20, queuedAt: 2, queued: 2, content: '第二条' });
    put(a, 4, 'run.user_input_injected', { to: 'main', chars: 13, inputId: 'ui_x1' });
    const b = newRunId();
    runStore.insert({ id: b, goal: '重启前在跑、没有补充', mode: 'free' });
    runStore.update(b, { status: 'running' });
    put(b, 1, 'run.started', {});

    const logs: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((...args) => { logs.push(args.join(' ')); });
    try {
      expect(engine.reconcileInterruptedRuns()).toBe(2);
    } finally {
      spy.mockRestore();
    }
    const lost = eventsOf(eventStore, a, 'run.user_input_undelivered');
    expect(lost).toHaveLength(1);
    expect(lost[0].inputs).toEqual([{ inputId: 'ui_x2', chars: 20, queuedAt: 2 }]);
    expect(lost[0].interrupted).toBe(true);
    expect(eventsOf(eventStore, b, 'run.user_input_undelivered')).toEqual([]);
    expect(logs.some(l => l.includes('1 条补充没来得及送达'))).toBe(true);
    expect(logs.join('\n')).not.toContain('第二条');
    void skillExecutor;
  });
});
