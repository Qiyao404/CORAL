import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'node:path';
import type { ChatRequest, Tool } from '../../types/index.js';

/**
 * 补充内容落库的开关（2026-12-25）：CORAL_PERSIST_USER_INPUT=false 时，收下的事件只记字数、不记正文
 * （有人不希望自己运行中补充的话落到事件表里）。代价是：没送达的话丢了就找不回来——"没送达"这件事本身照样报。
 */

process.env.CORAL_PERSIST_USER_INPUT = 'false';
const tmp = mkdtempSync(join(tmpdir(), 'coral-ui-off-'));
process.env.DATABASE_PATH = join(tmp, 'ui.db');
process.env.RUN_MAX_STEPS = '20';
process.env.RUN_MAX_TOKENS = '1000000';

const { platformConfig } = await import('../../services/config.js');
const { RunEngine } = await import('../run-engine.js');
const { RunEventStore } = await import('../../store/run-event-store.js');
const { CheckpointStore } = await import('../../store/checkpoint-store.js');
const { FilesystemSkillRegistry } = await import('../../skill-runtime/filesystem-registry.js');
const { SkillExecutor } = await import('../../skill-runtime/skill-executor.js');
const { closeDb } = await import('../../store/index.js');

afterAll(() => {
  closeDb();
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
});

describe('开关关掉：正文不落库，"收下了 / 没送达"照记', () => {
  it('收下的事件没有 content；没送达的事件照样列出编号与字数', async () => {
    expect(platformConfig.persistUserInput).toBe(false);     // 前提：开关确实是关的
    const skillsDir = join(tmp, 'skills');
    mkdirSync(skillsDir, { recursive: true });
    const skillRegistry = new FilesystemSkillRegistry(skillsDir);
    await skillRegistry.reloadAll();
    const eventStore = new RunEventStore();
    let engine!: InstanceType<typeof RunEngine>;
    let runId = '';
    const extraTools: Tool[] = [{
      name: 'cancel_now', description: '触发取消', inputSchema: { type: 'object' }, source: 'builtin', permission: 'auto',
      invoke: async () => { engine.injectUserInput(runId, '这句不该落库'); engine.cancelRun(runId); return { ok: true, data: {} }; },
    }];
    let n = 0;
    engine = new RunEngine({
      llm: {
        async chat(_req: ChatRequest): Promise<any> {
          return n++ === 0
            ? { stopReason: 'tool_use', toolCalls: [{ id: 'c9', name: 'cancel_now', input: {} }], usage: { inputTokens: 10, outputTokens: 5 } }
            : { content: '', stopReason: 'end', usage: { inputTokens: 10, outputTokens: 5 } };
        },
        async complete() { return { content: 'ok' }; },
        isDemoMode: () => false,
      } as any,
      skillRegistry, skillExecutor: new SkillExecutor(skillRegistry),
      runStore: new (await import('../../store/run-store.js')).RunStore(), eventStore, checkpointStore: new CheckpointStore(),
      mcpTools: () => extraTools,
    });
    ({ runId } = engine.startRun({ goal: '做 C' }));
    for (let i = 0; i < 100 && !['cancelled', 'failed', 'completed'].includes(engine.store.get(runId)!.status); i++) await new Promise(r => setTimeout(r, 50));
    await new Promise(r => setTimeout(r, 80));

    const TEXT = '这句不该落库';
    const received = eventStore.listByRun(runId, 0, 500).find(e => e.type === 'run.user_input_received')!.payload as any;
    expect(received.chars).toBe(TEXT.length);
    expect('content' in received).toBe(false);
    expect(eventStore.listByRun(runId, 0, 500).some(e => JSON.stringify(e.payload).includes(TEXT))).toBe(false);
    const lost = eventStore.listByRun(runId, 0, 500).find(e => e.type === 'run.user_input_undelivered')!.payload as any;
    expect(lost.inputs).toEqual([{ inputId: received.inputId, chars: TEXT.length, queuedAt: expect.any(Number) }]);
  });
});
