import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

/**
 * 费用估算（2026-12-23）。runs 表里一直有一列 cost_usd，但从来没有代码往里写过数——
 * 用户想知道"这个任务花了多少钱"只能自己拿 token 数去算。现在：
 *  · 模型配置里可以填单价（美元 / 百万 token：输入、缓存命中、输出三项；缓存那项可留空 = 按输入价算）；
 *  · 任务收尾时按全 run 的用量算一个估算值，连同"这个数是不是算出来的"一起落库、进 run.usage 事件；
 *  · 没填单价就不算：落 0 并标"未设单价"，界面写"未设单价"，不把 0 说成"没花钱"。
 * 单价是用户手填的，和模型服务商的实际账单可能有出入——所以处处叫"估算"。
 */

const tmp = mkdtempSync(join(tmpdir(), 'coral-usage-cost-'));
process.env.DATABASE_PATH = join(tmp, 'cost.db');
process.env.RUN_MAX_STEPS = '10';
process.env.RUN_MAX_TOKENS = '1000000';

const { estimateCostUsd, normalizeLlmPricing } = await import('../usage-cost.js');
const { saveLlmConfig, listLlmConfigs, getLlmConfigForRouting } = await import('../llm-config-service.js');
const { llmClient } = await import('../llm-client.js');
const { RunEngine } = await import('../../kernel/run-engine.js');
const { RunStore } = await import('../../store/run-store.js');
const { RunEventStore } = await import('../../store/run-event-store.js');
const { CheckpointStore } = await import('../../store/checkpoint-store.js');
const { FilesystemSkillRegistry } = await import('../../skill-runtime/filesystem-registry.js');
const { SkillExecutor } = await import('../../skill-runtime/skill-executor.js');
const { closeDb } = await import('../../store/index.js');

const runStore = new RunStore();
const eventStore = new RunEventStore();

beforeAll(async () => {
  const skillsDir = join(tmp, 'skills');
  mkdirSync(skillsDir, { recursive: true });
  await new FilesystemSkillRegistry(skillsDir).reloadAll();
});
afterAll(() => {
  closeDb();
  rmSync(tmp, { recursive: true, force: true });
});

describe('估算公式', () => {
  it('输入、输出各按各的单价；缓存命中的部分按缓存价（没给缓存价就按输入价）；没填单价 → null', () => {
    const pricing = { input: 2, output: 8 };
    expect(estimateCostUsd({ tokensIn: 1000, tokensOut: 500 }, pricing)).toBeCloseTo(0.006, 10);
    expect(estimateCostUsd({ tokensIn: 1000, tokensOut: 500, cachedTokens: 400 }, { ...pricing, cachedInput: 0.5 })).toBeCloseTo(0.0054, 10);
    // 缓存价缺省 = 输入价：600 × 2 + 400 × 2 + 500 × 8 = 6000，和不分缓存一样
    expect(estimateCostUsd({ tokensIn: 1000, tokensOut: 500, cachedTokens: 400 }, pricing)).toBeCloseTo(0.006, 10);
    expect(estimateCostUsd({ tokensIn: 0, tokensOut: 0 }, pricing)).toBe(0);
    expect(estimateCostUsd({ tokensIn: 1000, tokensOut: 500 }, null)).toBeNull();
    expect(estimateCostUsd({ tokensIn: 1000, tokensOut: 500 }, undefined)).toBeNull();
  });

  it('缓存数比输入数还大（不该发生的数据）→ 最多按全部输入都命中算，不出负数', () => {
    expect(estimateCostUsd({ tokensIn: 100, tokensOut: 0, cachedTokens: 500 }, { input: 2, cachedInput: 0.2, output: 8 })).toBeCloseTo(100 * 0.2 / 1e6, 12);
  });
});

describe('单价的校验与规范化', () => {
  it('不传 = 保持原值；null / 空串 / 空对象 / 三项都空 = 清掉', () => {
    const current = { input: 1, output: 2 };
    expect(normalizeLlmPricing(undefined, current)).toEqual(current);
    expect(normalizeLlmPricing(undefined, null)).toBeNull();
    for (const blank of [null, '', {}, { input: '', output: '' }, { input: undefined, output: ' ' }]) {
      expect(normalizeLlmPricing(blank, current), JSON.stringify(blank)).toBeNull();
    }
  });

  it('表单传来的是字符串也认；缓存价可留空；返回的是整理过的数', () => {
    expect(normalizeLlmPricing({ input: '2', output: '8' }, null)).toEqual({ input: 2, output: 8 });
    expect(normalizeLlmPricing({ input: '0.5', cachedInput: '', output: '1.25' }, null)).toEqual({ input: 0.5, output: 1.25 });
    expect(normalizeLlmPricing({ input: 1, cachedInput: 0.1, output: 2 }, null)).toEqual({ input: 1, cachedInput: 0.1, output: 2 });
    expect(normalizeLlmPricing({ input: 0, output: 0 }, null)).toEqual({ input: 0, output: 0 });     // 免费的模型是合法的
  });

  it('缺输入价或输出价、负数、不是数、不是对象 → 报错并说明', () => {
    const bad: unknown[] = [{ input: 1 }, { output: 1 }, { input: -1, output: 2 }, { input: 1, output: 'abc' }, { input: 1, output: NaN }, [1, 2], 'cheap', { input: 1, output: 2, cachedInput: -3 }];
    for (const item of bad) {
      expect(() => normalizeLlmPricing(item, null), JSON.stringify(item)).toThrow(/单价/);
    }
  });
});

describe('模型配置里的单价', () => {
  const base = { name: '计价测试', baseUrl: 'http://127.0.0.1:9/v1', model: 'm', apiKey: 'k' };

  it('新建时带上 → 列表里看得到；更新时不带 → 保留；传 null → 清掉', () => {
    const created = saveLlmConfig({ ...base, pricing: { input: 2, output: 8 } });
    expect(created.pricing).toEqual({ input: 2, output: 8 });
    expect(listLlmConfigs().find(p => p.profileId === created.profileId)?.pricing).toEqual({ input: 2, output: 8 });

    const renamed = saveLlmConfig({ profileId: created.profileId, ...base, name: '改个名字' });
    expect(renamed.pricing).toEqual({ input: 2, output: 8 });                       // 只改名字，单价不能丢

    saveLlmConfig({ profileId: created.profileId, ...base, pricing: null });
    expect(getLlmConfigForRouting(created.profileId)?.pricing ?? null).toBeNull();
  });

  it('单价不合法 → 报错，原配置一字不变', () => {
    const created = saveLlmConfig({ ...base, pricing: { input: 1, output: 1 } });
    expect(() => saveLlmConfig({ profileId: created.profileId, ...base, pricing: { input: 1, output: -5 } })).toThrow(/单价/);
    expect(getLlmConfigForRouting(created.profileId)?.pricing).toEqual({ input: 1, output: 1 });
  });

  it('按配置重配客户端时带上单价（保存接口在"设为生效"后就是这么做的）', () => {
    const active = saveLlmConfig({ ...base, name: '计价生效', pricing: { input: 3, cachedInput: 0.3, output: 9 }, setActive: true });
    const profile = getLlmConfigForRouting(active.profileId)!;
    expect(profile.isActive).toBe(true);                                           // 前提：确实是生效配置
    llmClient.reconfigureFromProfile(profile);
    expect(llmClient.pricing).toEqual({ input: 3, cachedInput: 0.3, output: 9 });
  });
});

describe('任务收尾时的记账', () => {
  async function waitTerminal(runId: string): Promise<void> {
    const t0 = Date.now();
    while (Date.now() - t0 < 5000) {
      const run = runStore.get(runId);
      if (!run || ['completed', 'failed', 'cancelled'].includes(run.status)) return;
      await new Promise(r => setTimeout(r, 30));
    }
    throw new Error('waitTerminal 超时');
  }

  function runOnce(llmExtra: Record<string, unknown>) {
    const skillRegistry = new FilesystemSkillRegistry(join(tmp, 'skills'));
    const llm: any = {
      async chat() {
        return { content: '回答', toolCalls: [], usage: { inputTokens: 1000, outputTokens: 500, cachedTokens: 400 }, stopReason: 'end' };
      },
      async complete() { return { content: '摘要' }; },
      ...llmExtra,
    };
    const engine = new RunEngine({
      llm, skillRegistry, skillExecutor: new SkillExecutor(skillRegistry),
      runStore, eventStore, checkpointStore: new CheckpointStore(),
    });
    return engine.startRun({ goal: '记账' });
  }

  it('生效配置有单价 → 按全 run 用量算出估算值落库并标"已计价"；run.usage 事件带上', async () => {
    // 前提：客户端确实带着单价（由上一组用例重配）
    expect(llmClient.pricing).toEqual({ input: 3, cachedInput: 0.3, output: 9 });
    const { runId } = runOnce({ pricing: llmClient.pricing });
    await waitTerminal(runId);
    const run = runStore.get(runId)!;
    // (1000 − 400) × 3 + 400 × 0.3 + 500 × 9 = 1800 + 120 + 4500 = 6420 / 1e6
    expect(run.cost_usd).toBeCloseTo(0.00642, 10);
    expect(run.cost_priced).toBe(1);
    const usage = eventStore.listByRun(runId).find(e => e.type === 'run.usage')!;
    expect(usage.payload.costUsd).toBeCloseTo(0.00642, 10);
    expect(usage.payload).toMatchObject({ tokensIn: 1000, tokensOut: 500, cachedTokens: 400 });
  });

  it('没填单价 → 不算：落 0 并标"未设单价"，run.usage 里 costUsd 为 null（不把 0 说成"没花钱"）', async () => {
    const { runId } = runOnce({ pricing: null });
    await waitTerminal(runId);
    const run = runStore.get(runId)!;
    expect(run.tokens_in + run.tokens_out).toBe(1500);                               // 前提：确实用了 token
    expect(run.cost_usd).toBe(0);
    expect(run.cost_priced).toBe(0);
    const usage = eventStore.listByRun(runId).find(e => e.type === 'run.usage')!;
    expect(usage.payload.costUsd).toBeNull();
  });

  it('模型客户端根本没有单价这个属性（旧桩 / 旧客户端）→ 按"未设单价"处理，不报错', async () => {
    const { runId } = runOnce({});
    await waitTerminal(runId);
    expect(runStore.get(runId)!.cost_priced).toBe(0);
  });
});
