import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { ChatRequest, ChatResponse } from '../../providers/types.js';

/**
 * 触发器单轮时限用到的两样东西（2026-12-18）：带原因的取消（结束原因、事件里都标明是时限），
 * 以及"这个 run 还在跑吗"的判断（防重叠也靠它）。用户手动取消的行为不变。
 */

const tmp = mkdtempSync(join(tmpdir(), 'coral-time-limit-'));
process.env.DATABASE_PATH = join(tmp, 'tl.db');
process.env.RUN_MAX_STEPS = '20';
process.env.RUN_MAX_TOKENS = '1000000';

const { RunEngine } = await import('../run-engine.js');
const { RunStore } = await import('../../store/run-store.js');
const { RunEventStore } = await import('../../store/run-event-store.js');
const { CheckpointStore } = await import('../../store/checkpoint-store.js');
const { FilesystemSkillRegistry } = await import('../../skill-runtime/filesystem-registry.js');
const { SkillExecutor } = await import('../../skill-runtime/skill-executor.js');
const { closeDb } = await import('../../store/index.js');

let engine: RunEngine;
let runStore: RunStore;
let eventStore: RunEventStore;

/** 一直挂着的模型：直到被取消 */
const hangingLLM = {
  async chat(req: ChatRequest): Promise<ChatResponse> {
    await new Promise((_, rej) => {
      const sig = req.signal;
      const onAbort = () => { const e = new Error('aborted'); e.name = 'AbortError'; rej(e); };
      if (sig?.aborted) onAbort(); else sig?.addEventListener('abort', onAbort, { once: true });
    });
    throw new Error('unreachable');
  },
  async complete(): Promise<{ content: string }> { return { content: 's' }; },
};

beforeAll(async () => {
  const skillsDir = join(tmp, 'skills');
  mkdirSync(skillsDir, { recursive: true });
  const skillRegistry = new FilesystemSkillRegistry(skillsDir);
  await skillRegistry.reloadAll();
  runStore = new RunStore();
  eventStore = new RunEventStore();
  engine = new RunEngine({ llm: hangingLLM as any, skillRegistry, skillExecutor: new SkillExecutor(skillRegistry), runStore, eventStore, checkpointStore: new CheckpointStore() });
});
afterAll(() => {
  closeDb();
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
});

const wait = (ms: number) => new Promise(r => setTimeout(r, ms));
async function waitStatus(runId: string, status: string, timeoutMs = 5000): Promise<void> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (runStore.get(runId)?.status === status) return;
    await wait(30);
  }
}
async function waitTerminal(runId: string, timeoutMs = 5000): Promise<void> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const run = runStore.get(runId);
    if (!run || ['completed', 'failed', 'cancelled'].includes(run.status)) return;
    await wait(30);
  }
}

describe('带原因的取消', () => {
  it('超过单轮时限：按取消收尾，结束原因是 time_limit，取消事件里标明原因', async () => {
    const { runId } = engine.startRun({ goal: '一直跑，直到被时限取消' });
    await waitStatus(runId, 'running');
    expect(engine.isRunActive(runId)).toBe(true); // 前提：还在跑

    const r = engine.cancelRun(runId, { endReason: 'time_limit', eventReason: 'trigger_time_limit', note: '超过触发器设定的单轮时限' });
    expect(r).toMatchObject({ ok: true, cancelled: true });
    await waitTerminal(runId);

    const run = runStore.get(runId)!;
    expect(run.status).toBe('cancelled');
    expect(run.end_reason).toBe('time_limit');
    const ev = eventStore.listByRun(runId).find(e => e.type === 'run.cancelled')!;
    expect(ev.payload.reason).toBe('trigger_time_limit');
    expect(ev.payload.note).toContain('时限');
    expect(engine.isRunActive(runId)).toBe(false);

    // 已经结束的 run 再"取消"一次：不算数（没有第二次取消事件）
    const again = engine.cancelRun(runId, { endReason: 'time_limit', eventReason: 'trigger_time_limit' });
    expect(again.cancelled).toBe(false);
    expect(eventStore.listByRun(runId).filter(e => e.type === 'run.cancelled')).toHaveLength(1);
  });

  it('用户手动取消照旧：结束原因 cancelled、事件原因 user_cancelled', async () => {
    const { runId } = engine.startRun({ goal: '另一个长任务' });
    await waitStatus(runId, 'running');
    expect(engine.cancelRun(runId)).toMatchObject({ ok: true, cancelled: true });
    await waitTerminal(runId);
    expect(runStore.get(runId)!.end_reason).toBe('cancelled');
    const ev = eventStore.listByRun(runId).find(e => e.type === 'run.cancelled')!;
    expect(ev.payload.reason).toBe('user_cancelled');
    expect(ev.payload.note).toBeUndefined();
  });

  it('等待审批 / 等待回答的 run 也算"还在跑"（防重叠不会把等人的那一轮当成结束了）', async () => {
    const { runId } = engine.startRun({ goal: '占位' });
    runStore.update(runId, { status: 'waiting_human' });
    expect(engine.isRunActive(runId)).toBe(true);
    runStore.update(runId, { status: 'completed' });
    expect(engine.isRunActive(runId)).toBe(false);
    expect(engine.isRunActive('no-such-run')).toBe(false);
  });
});
