import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { ChatRequest, ChatResponse } from '../../providers/types.js';
import type { Tool } from '../../tools/types.js';
import { toolOk } from '../../tools/types.js';

/**
 * A9 · 性能契约：只数操作次数、不量时间（2026-12-30）。
 *
 * 墙钟在共享机器上全是噪声；能守的是"操作次数随规模怎么长"。真实库里量到的形状（443 个任务）：
 * 每一步恰好 1 条检查点、检查点的消息行数 ≈ 2 × 步数——线性。这里用真引擎 + 脚本桩跑 N 与 10N 两种规模：
 *  · 检查点条数 == 步数（每步最多 1 条）；
 *  · 消息行数 ≤ 2 × 步数 + 常数，且 10N 规模的行数 ≤ 10 ×（N 规模的行数 + 常数）——不许平方增长；
 *  · 压缩每个上下文最多调 1 次模型摘要（没有触发压缩时必须是 0 次）。
 * 负载没发生判"未完成"：工具调用完成数必须等于步数，否则直接红——不拿"0 ≤ 上限"充数。
 */

const tmp = mkdtempSync(join(tmpdir(), 'coral-opcount-'));
process.env.DATABASE_PATH = join(tmp, 'opcount.db');
process.env.MEMORY_DIR = join(tmp, 'memory');
process.env.SKILLS_DIR = join(tmp, 'skills');
process.env.RUN_MAX_STEPS = '1000';
process.env.RUN_MAX_TOKENS = '50000000';
mkdirSync(process.env.MEMORY_DIR!, { recursive: true });
mkdirSync(process.env.SKILLS_DIR!, { recursive: true });

const { RunEngine } = await import('../run-engine.js');
const { RunStore } = await import('../../store/run-store.js');
const { RunEventStore } = await import('../../store/run-event-store.js');
const { CheckpointStore } = await import('../../store/checkpoint-store.js');
const { FilesystemSkillRegistry } = await import('../../skill-runtime/filesystem-registry.js');
const { SkillExecutor } = await import('../../skill-runtime/skill-executor.js');
const { getDb } = await import('../../store/db.js');
const { closeDb } = await import('../../store/index.js');
const { compressIfNeeded } = await import('../context-window.js');

let skillRegistry: InstanceType<typeof FilesystemSkillRegistry>;
let skillExecutor: InstanceType<typeof SkillExecutor>;
beforeAll(async () => {
  skillRegistry = new FilesystemSkillRegistry(process.env.SKILLS_DIR!);
  await skillRegistry.reloadAll();
  skillExecutor = new SkillExecutor(skillRegistry);
});
afterAll(() => {
  closeDb();
  rmSync(tmp, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
async function waitTerminal(store: InstanceType<typeof RunStore>, runId: string, ms = 60_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (['completed', 'failed', 'cancelled'].includes(store.get(runId)?.status ?? '')) { await sleep(100); return store.get(runId)!; }
    await sleep(15);
  }
  throw new Error(`任务没有进入终态（当前 ${store.get(runId)?.status}）`);
}

const quick: Tool = {
  name: 'quick', description: '立刻返回', inputSchema: { type: 'object' }, source: 'builtin', permission: 'auto', effects: { idempotent: true },
  invoke: async (input: any) => toolOk({ echoed: input, pad: 'x'.repeat(500) }),
};

/** 跑一个"先做 steps 步工具调用、再给最终回答"的任务，返回各 ledger 的计数 */
async function runSteps(steps: number) {
  const runStore = new RunStore();
  const eventStore = new RunEventStore();
  const checkpointStore = new CheckpointStore();
  let n = 0;
  const llm = {
    async chat(_req: ChatRequest): Promise<ChatResponse> {
      n++;
      if (n <= steps) return { content: '', toolCalls: [{ id: `c${n}`, name: 'quick', input: { i: n } }], usage: { inputTokens: 100, outputTokens: 20 }, stopReason: 'tool_use' } as ChatResponse;
      return { content: '做完了', toolCalls: [], usage: { inputTokens: 100, outputTokens: 20 }, stopReason: 'end' } as ChatResponse;
    },
    async complete() { return { content: '（测试摘要器）' }; },
    isDemoMode: () => false,
  };
  const engine = new RunEngine({ llm, skillRegistry, skillExecutor, mcpTools: () => [quick], runStore, eventStore, checkpointStore } as any);
  const { runId } = engine.startRun({ goal: '数一数操作次数' });
  const run = await waitTerminal(runStore, runId);
  expect(run.status).toBe('completed');
  const db = getDb();
  const events = eventStore.listByRun(runId, 0, 5000);
  return {
    runId,
    toolDone: events.filter(e => e.type === 'tool.call_completed' && e.payload.tool === 'quick').length,
    compressed: events.filter(e => e.type === 'loop.context_compressed').length,
    checkpoints: checkpointStore.listByRun(runId).length,
    checkpointRows: (db.prepare(`SELECT COUNT(*) AS n FROM checkpoints WHERE run_id = ?`).get(runId) as any).n,
    messageRows: (db.prepare(`SELECT COUNT(*) AS n FROM checkpoint_messages WHERE run_id = ?`).get(runId) as any).n,
  };
}

describe('A9 · 性能契约（数操作次数，不量时间）', () => {
  const N = 20;
  it(`N=${N} 步与 10N=${N * 10} 步：每步恰好 1 条检查点；消息行数线性；没到压缩水位就不压缩`, async () => {
    const small = await runSteps(N);
    const large = await runSteps(N * 10);
    // 负载确实发生了：每一步都真的完成了一次工具调用
    expect(small.toolDone).toBe(N);
    expect(large.toolDone).toBe(N * 10);
    // 每步恰好 1 条检查点（真引擎一步一存）
    expect(small.checkpoints).toBe(N + 1);
    expect(large.checkpoints).toBe(N * 10 + 1);
    expect(small.checkpointRows).toBe(small.checkpoints);
    // 消息行数 ≤ 2 × 步数 + 常数（每步 assistant + tool 各一行；首尾的提问与终答、平台的时间提醒等注记算在常数里）
    const SLACK = 8;
    expect(small.messageRows, `N=${N} 的消息行数 ${small.messageRows}`).toBeLessThanOrEqual(2 * N + SLACK);
    expect(large.messageRows, `N=${N * 10} 的消息行数 ${large.messageRows}`).toBeLessThanOrEqual(2 * N * 10 + SLACK);
    // 线性：10N 规模的行数不超过 10 ×（N 规模 + 常数）——不许平方增长
    expect(large.messageRows).toBeLessThanOrEqual(10 * (small.messageRows + SLACK));
    // 没到压缩水位：一次压缩都不该发生（收尾时记忆蒸馏也会调模型，那是另一本账，不算压缩）
    expect(small.compressed + large.compressed).toBe(0);
  }, 180_000);

  it('压缩本身：一次 compressIfNeeded 最多调 1 次模型摘要', async () => {
    const messages = Array.from({ length: 400 }, (_, i) => ({ role: (i % 2 ? 'assistant' : 'user') as 'assistant' | 'user', content: `第 ${i} 条 `.repeat(60) }));
    let calls = 0;
    const r = await compressIfNeeded(messages as any, {
      maxTotalChars: 60_000,
      keepRecent: 20,
      summarize: async () => { calls++; return '早期对话的摘要'; },
    });
    expect(calls).toBeLessThanOrEqual(1);
    expect(r.compressed).toBe(true); // 前提：这次确实触发了压缩（否则"0 次"不算数）
  });
});
