import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'node:path';
import type { ChatRequest, Tool } from '../../types/index.js';

/**
 * "证据不支持就不动"的留痕要落到任务自己的事件流里（2026-12-25）：
 * 任务跑完后引擎调用复盘管线时给它一个留痕出口；管线说"看过、不改"，这条就进这个任务的事件。
 * 这里用替身盯着"引擎给了出口、出口写进的是本任务的事件流"；什么情况下该留痕由服务层自己的用例管。
 */

const tmp = mkdtempSync(join(tmpdir(), 'coral-evo-trace-'));
process.env.DATABASE_PATH = join(tmp, 'evo-trace.db');
process.env.RUN_MAX_STEPS = '40';
process.env.RUN_MAX_TOKENS = '1000000';
process.env.MEMORY_DISTILL = 'false';

const { RunEngine } = await import('../run-engine.js');
const { RunStore } = await import('../../store/run-store.js');
const { RunEventStore } = await import('../../store/run-event-store.js');
const { CheckpointStore } = await import('../../store/checkpoint-store.js');
const { FilesystemSkillRegistry } = await import('../../skill-runtime/filesystem-registry.js');
const { SkillExecutor } = await import('../../skill-runtime/skill-executor.js');
const { closeDb } = await import('../../store/index.js');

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

const tick: Tool = {
  name: 'tick', description: '记一步', inputSchema: { type: 'object' }, source: 'builtin', permission: 'auto',
  invoke: async () => ({ ok: true, data: {} }),
};
/** 模型先调 toolTurns 次工具（每次入参都不一样——同样的调用连着重复会被判定为原地打转），然后给最终回答 */
function makeEngine(toolTurns: number) {
  let n = 0;
  const runStore = new RunStore();
  const eventStore = new RunEventStore();
  const engine = new RunEngine({
    llm: {
      async chat(req: ChatRequest): Promise<any> {
        n++;
        return n <= toolTurns
          ? { content: '', toolCalls: [{ id: `c${n}`, name: 'tick', input: { n } }], usage: { inputTokens: 10, outputTokens: 5 }, stopReason: 'tool_use' }
          : { content: '做完了', toolCalls: [], usage: { inputTokens: 10, outputTokens: 5 }, stopReason: 'end' };
      },
      async complete() { return { content: 'ok' }; },
      isDemoMode: () => false,
    } as any,
    skillRegistry, skillExecutor,
    runStore, eventStore, checkpointStore: new CheckpointStore(),
    mcpTools: () => [tick],
  });
  return { engine, runStore, eventStore };
}
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const noChange = (eventStore: RunEventStore, runId: string) =>
  eventStore.listByRun(runId, 0, 2000).filter(e => e.type === 'evolution.no_change');

describe('复盘管线的留痕出口通到任务的事件流', () => {
  it('任务正常跑完 → 引擎调用复盘管线时带上出口；出口写一条，就出现在这个任务的事件里', async () => {
    const { engine, runStore, eventStore } = makeEngine(9);
    const spy = vi.spyOn(engine.evolutionService, 'considerRun').mockImplementation(async (input: any) => {
      input.onEvent?.('evolution.no_change', { stage: 'skill_new', outcome: 'skip', note: '' });
      return { kind: 'no_change', stage: 'skill_new', outcome: 'skip', note: '' } as any;
    });

    const { runId } = engine.startRun({ goal: '把这件事做九步' });
    for (let i = 0; i < 100 && runStore.get(runId)!.status !== 'completed'; i++) await sleep(50);
    for (let i = 0; i < 100 && noChange(eventStore, runId).length === 0; i++) await sleep(50);

    expect(runStore.get(runId)!.status).toBe('completed');
    expect(spy).toHaveBeenCalledTimes(1); // 前提：引擎确实调了复盘管线
    expect(spy.mock.calls[0][0].runId).toBe(runId);
    expect(typeof spy.mock.calls[0][0].onEvent).toBe('function');

    const events = noChange(eventStore, runId);
    expect(events).toHaveLength(1);
    expect(events[0].runId).toBe(runId);
    expect(events[0].payload).toEqual({ runId, stage: 'skill_new', outcome: 'skip', note: '' });
    spy.mockRestore();
  });

  it('复盘管线没调用出口 → 任务事件里没有这一条（不是"每次跑完都留"）', async () => {
    const { engine, runStore, eventStore } = makeEngine(9);
    const spy = vi.spyOn(engine.evolutionService, 'considerRun').mockImplementation(async () => ({ kind: 'not_asked' } as any));

    const { runId } = engine.startRun({ goal: '这件事没什么可学的' });
    for (let i = 0; i < 100 && runStore.get(runId)!.status !== 'completed'; i++) await sleep(50);
    await sleep(150);

    expect(spy).toHaveBeenCalledTimes(1); // 前提：管线被调用了，只是它没留痕
    expect(noChange(eventStore, runId)).toEqual([]);
    spy.mockRestore();
  });
});
