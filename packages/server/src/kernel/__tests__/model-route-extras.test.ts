import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

/**
 * 模型路由的装配（按 run 指定一份模型配置）：给这个 run 单独建的客户端，必须带上那份配置里的
 * CA 证书与额外请求体字段——漏了的话，带自签证书的自建端点一被"按题切换"就连不上。
 * 端点用本机回环地址上必然拒连的端口：不碰外网，也不依赖任何真实部署。
 */

const tmp = mkdtempSync(join(tmpdir(), 'coral-route-extras-'));
process.env.DATABASE_PATH = join(tmp, 'route.db');
process.env.RUN_MAX_STEPS = '5';
process.env.RUN_MAX_TOKENS = '1000000';
process.env.LLM_MAX_RETRIES = '0';

const { RunEngine } = await import('../run-engine.js');
const { RunStore } = await import('../../store/run-store.js');
const { RunEventStore } = await import('../../store/run-event-store.js');
const { CheckpointStore } = await import('../../store/checkpoint-store.js');
const { FilesystemSkillRegistry } = await import('../../skill-runtime/filesystem-registry.js');
const { SkillExecutor } = await import('../../skill-runtime/skill-executor.js');
const { saveLlmConfig } = await import('../../services/llm-config-service.js');
const { OpenAICompatProvider } = await import('../../providers/openai-compat.js');
const { TEST_CERT_PEM } = await import('../../providers/__tests__/fixtures/test-cert.js');
const { closeDb } = await import('../../store/index.js');

let engine: RunEngine;
let runStore: RunStore;
let eventStore: RunEventStore;
const LOOPBACK = 'https://127.0.0.1:1/v1';

beforeAll(async () => {
  const skillsDir = join(tmp, 'skills');
  mkdirSync(skillsDir, { recursive: true });
  const skillRegistry = new FilesystemSkillRegistry(skillsDir);
  await skillRegistry.reloadAll();
  runStore = new RunStore();
  eventStore = new RunEventStore();
  engine = new RunEngine({
    // 默认模型：这个 run 不该用到它（用到就说明路由没生效）
    llm: { chat: async () => { throw new Error('默认模型不该被调用'); }, complete: async () => ({ content: 's' }) } as any,
    skillRegistry,
    skillExecutor: new SkillExecutor(skillRegistry),
    runStore,
    eventStore,
    checkpointStore: new CheckpointStore(),
  });
});
afterAll(() => {
  closeDb();
  rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
});

describe('RunEngine 装配 · 模型路由带上证书与额外字段', () => {
  it('按 run 指定一份带证书的配置 → 这个 run 的客户端带着证书（装上自定义通道）和额外字段', async () => {
    const target = saveLlmConfig({
      name: '自建端点', baseUrl: LOOPBACK, model: 'unit-model', apiKey: 'sk-unit-test-0001',
      caCert: TEST_CERT_PEM, extraBody: { reasoning_effort: 'low' }, setActive: false,
    });
    const clientSpy = vi.spyOn(OpenAICompatProvider as any, 'clientOptions');
    // 请求方法上的探针：拿到"这次请求是谁发的"，看它身上带的额外字段
    const streamSpy = vi.spyOn(OpenAICompatProvider.prototype as any, 'stream');
    const completeSpy = vi.spyOn(OpenAICompatProvider.prototype as any, 'complete');
    try {
      const { runId } = engine.startRun({ goal: '只验证路由', modelProfileId: target.profileId });
      for (let i = 0; i < 200; i++) {
        await new Promise(r => setTimeout(r, 50));
        if (['completed', 'failed'].includes(runStore.get(runId).status)) break;
      }
      // 前提：这次 run 确实按指定配置路由了，并且真的向模型发过请求
      const routed = eventStore.listByRun(runId, 0, 500).filter(e => e.type === 'run.model_routed');
      expect(routed).toHaveLength(1);
      expect(streamSpy.mock.calls.length + completeSpy.mock.calls.length).toBeGreaterThanOrEqual(1);

      const configs = clientSpy.mock.calls.map(c => c[0]);
      const index = configs.findIndex(c => c.baseUrl === LOOPBACK);
      expect(index).toBeGreaterThanOrEqual(0);
      expect(configs[index]).toMatchObject({ baseUrl: LOOPBACK, model: 'unit-model', caCert: TEST_CERT_PEM });
      expect(typeof clientSpy.mock.results[index].value.fetch).toBe('function');

      const sender = [...streamSpy.mock.instances, ...completeSpy.mock.instances][0];
      expect(sender.model).toBe('unit-model');
      expect(sender.extra).toEqual({ reasoning_effort: 'low' });
    } finally {
      clientSpy.mockRestore();
      streamSpy.mockRestore();
      completeSpy.mockRestore();
    }
  }, 20_000);
});
