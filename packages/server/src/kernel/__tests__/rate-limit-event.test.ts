import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

/**
 * 模型限流（429）在任务事件流里的样子（2026-12-23）。
 * 以前限流只能从服务端日志里看到一行"[HTTP 429]"；现在任务自己的事件里有一条 loop.rate_limited：
 * 第几次重试、服务端说多久恢复、一句给人看的话——事后查"那次为什么卡了半天"不用再翻日志。
 * 只观测：重试节奏不变，任务照常跑完。
 */

const tmp = mkdtempSync(join(tmpdir(), 'coral-ratelimit-'));
process.env.DATABASE_PATH = join(tmp, 'runs.db');
process.env.RUN_MAX_STEPS = '10';
process.env.RUN_MAX_TOKENS = '1000000';

const { RunEngine } = await import('../../kernel/run-engine.js');
const { RunStore } = await import('../../store/run-store.js');
const { RunEventStore } = await import('../../store/run-event-store.js');
const { CheckpointStore } = await import('../../store/checkpoint-store.js');
const { FilesystemSkillRegistry } = await import('../../skill-runtime/filesystem-registry.js');
const { SkillExecutor } = await import('../../skill-runtime/skill-executor.js');
const { closeDb } = await import('../../store/index.js');
const { withRetry, withRateLimitObserver } = await import('../../providers/retry.js');

const runStore = new RunStore();
const eventStore = new RunEventStore();
const checkpointStore = new CheckpointStore();

beforeAll(async () => {
  const skillsDir = join(tmp, 'skills');
  mkdirSync(skillsDir, { recursive: true });
  await new FilesystemSkillRegistry(skillsDir).reloadAll();
});
afterAll(() => {
  closeDb();
  rmSync(tmp, { recursive: true, force: true });
});

async function waitTerminal(runId: string, timeoutMs = 5000): Promise<void> {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const run = runStore.get(runId);
    if (!run || ['completed', 'failed', 'cancelled'].includes(run.status)) return;
    await new Promise(r => setTimeout(r, 30));
  }
}

function newEngine(llm: any): RunEngine {
  const skillRegistry = new FilesystemSkillRegistry(join(tmp, 'skills'));
  return new RunEngine({ llm, skillRegistry, skillExecutor: new SkillExecutor(skillRegistry), runStore, eventStore, checkpointStore });
}

describe('模型限流：loop.rate_limited 事件', () => {
  it('第一次调用被限流、重试后成功：记一条事件（第几次重试、服务端说多久恢复、一句给人看的话），任务照常跑完', async () => {
    let k = 0;
    const llm = {
      calls: 0,
      // 模拟真实的链路：循环把观察者交给 chatStream，chatStream 把它挂到这次调用的上下文里，provider 内部的重试才找得到
      async chatStream(_req: any, onDelta: (d: string) => void, _onReasoning: unknown, onRateLimit?: (info: any) => void) {
        this.calls++;
        const attempt = () => withRetry(async () => {
          k++;
          if (k <= 2) throw Object.assign(new Error('rate limited'), { status: 429, headers: { 'retry-after': '20' } });
          onDelta('最终回答');
          return { content: '最终回答', toolCalls: [], usage: { inputTokens: 1, outputTokens: 1 }, stopReason: 'end' as const };
        }, { maxRetries: 3, baseDelayMs: 1, maxDelayMs: 2 });
        return onRateLimit ? withRateLimitObserver(onRateLimit, attempt) : attempt();
      },
      async chat() { throw new Error('不该走到非流式路径'); },
      async complete() { return { content: '摘要' }; },
    };

    const { runId } = newEngine(llm).startRun({ goal: '限流观测' });
    await waitTerminal(runId);

    // 前提：模型确实被限流过两次、任务确实跑完了
    expect(k).toBe(3);
    expect(runStore.get(runId)?.status).toBe('completed');

    const events = eventStore.listByRun(runId).filter(e => e.type === 'loop.rate_limited');
    expect(events.map(e => [e.payload.attempt, e.payload.retryAfterMs, e.payload.source, e.payload.agentId])).toEqual([
      [1, 20_000, 'retry-after', 'main'],
      [2, 20_000, 'retry-after', 'main'],
    ]);
    expect(typeof events[0].payload.step).toBe('number');
    expect(events[0].payload.error).toBe('[HTTP 429] rate limited');
    expect(events[0].payload.message).toMatch(/^模型服务限流（HTTP 429）：服务端说约 20 秒后恢复；第 1 次重试在 \d 毫秒后发出$/);
  });
});
// 重试耗尽后任务失败、失败信息里带"约多久恢复"：那一步在 LLMClient 里做，见 services/__tests__/llm-client-retry.test.ts
