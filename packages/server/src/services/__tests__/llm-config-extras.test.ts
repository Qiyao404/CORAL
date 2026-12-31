import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

/**
 * 模型配置的两个可选字段（自建模型服务用，2026-12-17）：
 *  · caCert —— 该端点自带的 CA 证书（私有部署常用自签证书；信任它、保留主机名校验）
 *  · extraBody —— 随请求带上的额外请求体字段（思考档位 / 思考预算……）
 * 覆盖：保存时校验、省略=保持 / 空=清掉、接口回显（明文密钥照旧不出现）、激活后运行中的客户端跟上。
 * 这里不出现任何真实部署的地址、模型名或证书；证书是单测专用的自签证书。
 */

const tmp = mkdtempSync(join(tmpdir(), 'coral-llm-extras-'));
process.env.DATABASE_PATH = join(tmp, 'test.db');

const Fastify = (await import('fastify')).default;
const { registerSystemRoutes } = await import('../../api/system.routes.js');
const { saveLlmConfig, activateLlmConfig, normalizeLlmExtras } = await import('../llm-config-service.js');
const { llmConfigStore, closeDb } = await import('../../store/index.js');
const { llmClient, LLMClient } = await import('../llm-client.js');
const { OpenAICompatProvider } = await import('../../providers/openai-compat.js');
const { TEST_CERT_PEM } = await import('../../providers/__tests__/fixtures/test-cert.js');

const BASE = { baseUrl: 'https://unit.test/v1', model: 'unit-model', apiKey: 'sk-unit-test-0001' };
const EXTRA = { reasoning_effort: 'low', reasoning_budget_tokens: 512 };
const listAll = () => llmConfigStore.getAll();

let app: ReturnType<typeof Fastify>;

beforeAll(async () => {
  app = Fastify();
  registerSystemRoutes(app, { listAll: () => [] } as any);
  await app.ready();
});
afterAll(async () => {
  closeDb();
  await app.close();
  rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
});

describe('normalizeLlmExtras：省略 = 保持原值，空 = 清掉', () => {
  it('两个字段都没传 → 原值不变', () => {
    expect(normalizeLlmExtras({}, { caCert: TEST_CERT_PEM, extraBody: EXTRA })).toEqual({ caCert: TEST_CERT_PEM, extraBody: EXTRA });
    expect(normalizeLlmExtras({}, {})).toEqual({ caCert: null, extraBody: null });
  });

  it('传 null / 空文本 / 空对象 → 清掉', () => {
    expect(normalizeLlmExtras({ caCert: null, extraBody: null }, { caCert: TEST_CERT_PEM, extraBody: EXTRA })).toEqual({ caCert: null, extraBody: null });
    expect(normalizeLlmExtras({ caCert: '   ', extraBody: {} }, { caCert: TEST_CERT_PEM, extraBody: EXTRA })).toEqual({ caCert: null, extraBody: null });
  });

  it('证书去掉首尾空白；额外字段返回的是拷贝（之后改传入的对象不影响已保存的值）', () => {
    const input = { reasoning_effort: 'low' };
    const out = normalizeLlmExtras({ caCert: `  \n${TEST_CERT_PEM}\n  `, extraBody: input });
    expect(out.caCert).toBe(TEST_CERT_PEM);
    input.reasoning_effort = 'xhigh';
    expect(out.extraBody).toEqual({ reasoning_effort: 'low' });
  });
});

describe('保存配置：落库、保留、清掉', () => {
  it('新建时带上证书与额外字段 → 落库后读回一致', () => {
    const created = saveLlmConfig({ name: '自建端点', ...BASE, caCert: TEST_CERT_PEM, extraBody: EXTRA, setActive: false });
    expect(created.profileId).toBeTruthy(); // 前提：确实建出来了
    const stored = llmConfigStore.get(created.profileId)!;
    expect(stored.caCert).toBe(TEST_CERT_PEM);
    expect(stored.extraBody).toEqual(EXTRA);
  });

  it('请求里不带这两个字段（只改名字 / 只换密钥）→ 原样保留', () => {
    const target = listAll().find(p => p.name === '自建端点')!;
    expect(target.caCert).toBe(TEST_CERT_PEM); // 前提：这条配置确实带证书
    const renamed = saveLlmConfig({ profileId: target.profileId, name: '自建端点·改名', ...BASE });
    const stored = llmConfigStore.get(renamed.profileId)!;
    expect(stored.name).toBe('自建端点·改名');
    expect(stored.caCert).toBe(TEST_CERT_PEM);
    expect(stored.extraBody).toEqual(EXTRA);
  });

  it('别的配置被设为生效时（本配置"下岗"）→ 本配置的证书与额外字段不丢', () => {
    saveLlmConfig({ name: '另一个', baseUrl: 'https://other.test/v1', model: 'other-model', apiKey: 'sk-other-test', setActive: true });
    const mine = listAll().find(p => p.name === '自建端点·改名')!;
    expect(mine.isActive).toBe(false); // 前提：确实被切下去了
    expect(mine.caCert).toBe(TEST_CERT_PEM);
    expect(mine.extraBody).toEqual(EXTRA);
  });

  it('显式清掉：空文本 / null → 两个字段消失，其它字段不动', () => {
    const before = listAll().find(p => p.name === '自建端点·改名')!;
    const updated = saveLlmConfig({ profileId: before.profileId, name: before.name, baseUrl: before.baseUrl, model: before.model, caCert: '', extraBody: null });
    const stored = llmConfigStore.get(updated.profileId)!;
    expect(stored.caCert).toBeUndefined();
    expect(stored.extraBody).toBeUndefined();
    expect(stored.name).toBe(before.name);
    expect(stored.apiKey).toBe(BASE.apiKey);
  });
});

describe('保存配置：不合法就报错，原配置不动', () => {
  it('证书不是 PEM、或 PEM 解析不了 → 报错说明是证书的问题，原配置一字不变', () => {
    const target = listAll().find(p => p.name === '自建端点·改名')!;
    saveLlmConfig({ profileId: target.profileId, name: target.name, baseUrl: target.baseUrl, model: target.model, caCert: TEST_CERT_PEM, extraBody: EXTRA });
    const before = llmConfigStore.get(target.profileId);
    expect(before?.caCert).toBe(TEST_CERT_PEM); // 前提：原配置带着证书
    for (const bad of ['hello', '-----BEGIN CERTIFICATE-----\nabc\n-----END CERTIFICATE-----', '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----']) {
      expect(() => saveLlmConfig({ profileId: target.profileId, name: target.name, baseUrl: target.baseUrl, model: target.model, caCert: bad })).toThrow(/CA 证书/);
    }
    expect(llmConfigStore.get(target.profileId)).toEqual(before);
  });

  it('额外字段想覆盖运行时管理的字段（模型 / 消息 / 工具 / 流式开关……）→ 报错并列出是哪几个', () => {
    const target = listAll().find(p => p.name === '自建端点·改名')!;
    const before = llmConfigStore.get(target.profileId);
    expect(() => saveLlmConfig({ profileId: target.profileId, name: target.name, baseUrl: target.baseUrl, model: target.model, extraBody: { reasoning_effort: 'low', stream: true, tools: [] } }))
      .toThrow(/stream、tools/);
    expect(() => saveLlmConfig({ profileId: target.profileId, name: target.name, baseUrl: target.baseUrl, model: target.model, extraBody: { model: 'evil' } }))
      .toThrow(/model/);
    expect(llmConfigStore.get(target.profileId)).toEqual(before);
    // 新建路径同样拦住，且不会留下半条配置
    const count = llmConfigStore.count();
    expect(() => saveLlmConfig({ name: '坏配置', ...BASE, extraBody: { messages: [] } })).toThrow(/messages/);
    expect(llmConfigStore.count()).toBe(count);
    // 报错要说清楚是哪一种：不是 PEM、还是 PEM 解析不了（排查时不用猜）
    expect(() => saveLlmConfig({ profileId: target.profileId, name: target.name, baseUrl: target.baseUrl, model: target.model, caCert: 'hello' }))
      .toThrow(/CA 证书格式不对/);
    expect(() => saveLlmConfig({ profileId: target.profileId, name: target.name, baseUrl: target.baseUrl, model: target.model, caCert: '-----BEGIN CERTIFICATE-----\nabc\n-----END CERTIFICATE-----' }))
      .toThrow(/CA 证书无法解析/);
  });

  it('额外字段不是对象（数组 / 字符串 / 数字）→ 报错', () => {
    for (const bad of [[1, 2], 'reasoning_effort=low', 5]) {
      expect(() => saveLlmConfig({ name: '坏配置', ...BASE, extraBody: bad as any })).toThrow(/JSON 对象/);
    }
  });
});

describe('接口：回显与校验', () => {
  const post = (payload: Record<string, unknown>) => app.inject({ method: 'POST', url: '/api/llm/configs', payload: payload as any });
  const items = async () => (await app.inject({ method: 'GET', url: '/api/llm/configs' })).json().items as Array<Record<string, any>>;

  it('平台摘要与模型列表一致地隐藏短密钥，另存为备用配置时返回保存的编号', async () => {
    const current = await post({ name: '短值校验', ...BASE, setActive: true, apiKey: 'ab12' });
    expect(current.statusCode).toBe(200);
    const masked = current.json().items.find((i: any) => i.isActive);
    expect(masked.hasApiKey).toBe(true);
    expect(masked.apiKeyMasked).toBe('****');
    const config = (await app.inject('/api/config')).json();
    expect(config.llmProfileId).toBe(masked.profileId);
    expect(config.llmApiKey).toBe(masked.apiKeyMasked);
    const spare = await post({ name: '备用配置', ...BASE, setActive: false });
    const saved = spare.json().items.find((i: any) => i.name === '备用配置');
    expect(spare.json().activeProfileId).toBe(masked.profileId);
    expect(spare.json().savedProfileId).toBe(saved.profileId);
  });

  it('新建后列表里能看到证书与额外字段；明文密钥不出现在响应里（照旧脱敏）', async () => {
    const res = await post({ name: '接口建的自建端点', ...BASE, caCert: TEST_CERT_PEM, extraBody: EXTRA });
    expect(res.statusCode).toBe(200);
    expect(res.json()).not.toHaveProperty('error');
    expect(JSON.stringify(res.json())).not.toContain(BASE.apiKey);

    const item = (await items()).find(i => i.name === '接口建的自建端点')!;
    expect(item).toBeTruthy(); // 前提：列表里确实有这条
    expect(item.caCert).toBe(TEST_CERT_PEM);
    expect(item.extraBody).toEqual(EXTRA);
    expect(item).not.toHaveProperty('apiKey');
    expect(item.hasApiKey).toBe(true);
    expect(item.apiKeyMasked).toBe('*'.repeat(BASE.apiKey.length - 4) + '0001');
  });

  it('更新时不带这两个字段 → 保留；带空 → 清掉', async () => {
    const item = (await items()).find(i => i.name === '接口建的自建端点')!;
    expect(item.caCert).toBe(TEST_CERT_PEM); // 前提

    const keep = await post({ profileId: item.profileId, name: '接口建的自建端点·改名', baseUrl: BASE.baseUrl, model: BASE.model });
    expect(keep.statusCode).toBe(200);
    const kept = (await items()).find(i => i.profileId === item.profileId)!;
    expect(kept.caCert).toBe(TEST_CERT_PEM);
    expect(kept.extraBody).toEqual(EXTRA);

    const clear = await post({ profileId: item.profileId, name: kept.name, baseUrl: BASE.baseUrl, model: BASE.model, caCert: '', extraBody: null });
    expect(clear.statusCode).toBe(200);
    const cleared = (await items()).find(i => i.profileId === item.profileId)!;
    expect(cleared).not.toHaveProperty('caCert');
    expect(cleared).not.toHaveProperty('extraBody');
    expect(cleared.hasApiKey).toBe(true);
  });

  it('证书不合法 → 400 + 说明原因；配置列表里没有多出条目', async () => {
    const count = (await items()).length;
    const bad = await post({ name: '坏证书的配置', ...BASE, caCert: 'hello' });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toMatch(/CA 证书/);
    expect(await items()).toHaveLength(count);
    const badExtra = await post({ name: '坏字段的配置', ...BASE, extraBody: { stream: true } });
    expect(badExtra.statusCode).toBe(400);
    expect(badExtra.json().error).toMatch(/stream/);
    expect(await items()).toHaveLength(count);
  });

  it('保存时勾选"设为生效" → 运行中的客户端同样跟上（不用再点一次激活）', async () => {
    const spy = vi.spyOn(OpenAICompatProvider as any, 'clientOptions');
    try {
      const res = await post({ name: '接口建的自建端点·设为生效', ...BASE, caCert: TEST_CERT_PEM, extraBody: EXTRA, setActive: true });
      expect(res.statusCode).toBe(200);
      expect(res.json().activeProfileId).toBeTruthy();
      expect(res.json().items.find((i: Record<string, any>) => i.name === '接口建的自建端点·设为生效').isActive).toBe(true);
      expect(spy).toHaveBeenCalled(); // 前提：保存后确实重建了客户端
      const configs = spy.mock.calls.map(c => c[0]);
      const savedConfig = configs.find(c => c.model === BASE.model && c.baseUrl === BASE.baseUrl && c.caCert === TEST_CERT_PEM);
      expect(savedConfig).toBeTruthy();
      expect(typeof spy.mock.results[configs.indexOf(savedConfig!)].value.fetch).toBe('function');
      expect((llmClient as any).provider.extra).toEqual(EXTRA);
    } finally {
      spy.mockRestore();
    }
  });

  it('激活带证书的配置 → 运行中的模型客户端立刻换成带证书的通道，并带上额外字段', async () => {
    const item = (await items()).find(i => i.name === '接口建的自建端点·改名')!;
    await post({ profileId: item.profileId, name: item.name, baseUrl: BASE.baseUrl, model: BASE.model, caCert: TEST_CERT_PEM, extraBody: EXTRA });

    const spy = vi.spyOn(OpenAICompatProvider as any, 'clientOptions');
    try {
      const res = await app.inject({ method: 'POST', url: `/api/llm/configs/${item.profileId}/activate` });
      expect(res.statusCode).toBe(200);
      expect(res.json().activeProfileId).toBe(item.profileId);
      expect(spy).toHaveBeenCalledTimes(1); // 前提：激活确实重建了一次客户端
      const [config, options] = [spy.mock.calls[0][0], spy.mock.results[0].value];
      expect(config.baseUrl).toBe(BASE.baseUrl);
      expect(config.model).toBe(BASE.model);
      expect(typeof options.fetch).toBe('function');
      expect((llmClient as any).provider.extra).toEqual(EXTRA);
      expect(llmClient.getCurrentConfig()).toMatchObject({ baseUrl: BASE.baseUrl, model: BASE.model });
    } finally {
      spy.mockRestore();
    }
  });
});

describe('LLMClient.reconfigureFromProfile：按配置重配的唯一入口', () => {
  const profile = (overrides: Record<string, unknown>) => ({
    profileId: 'p', name: 'p', provider: 'openai-compat' as const, baseUrl: BASE.baseUrl, model: BASE.model,
    apiKey: BASE.apiKey, isActive: false, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', ...overrides,
  });

  it('带证书与额外字段的配置 → 供应商拿到证书（装上自定义通道）和额外字段', () => {
    const spy = vi.spyOn(OpenAICompatProvider as any, 'clientOptions');
    try {
      const client = new LLMClient();
      spy.mockClear();
      client.reconfigureFromProfile(profile({ caCert: TEST_CERT_PEM, extraBody: EXTRA }));
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy.mock.calls[0][0].caCert).toBe(TEST_CERT_PEM);
      expect(typeof spy.mock.results[0].value.fetch).toBe('function');
      expect((client as any).provider.extra).toEqual(EXTRA);
      expect(client.getCurrentConfig()).toEqual({ baseUrl: BASE.baseUrl, model: BASE.model, provider: 'openai-compat' });
    } finally {
      spy.mockRestore();
    }
  });

  it('没有证书与额外字段的配置 → 不装证书通道（fetch 里就是全局 fetch，外面只包着限流观测），额外字段为空', async () => {
    const spy = vi.spyOn(OpenAICompatProvider as any, 'clientOptions');
    const real = globalThis.fetch;
    try {
      const client = new LLMClient();
      spy.mockClear();
      client.reconfigureFromProfile(profile({}));
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy.mock.calls[0][0].caCert ?? null).toBeNull();         // 没有证书 → 不装证书通道
      const wrapped = spy.mock.results[0].value.fetch;
      expect(typeof wrapped).toBe('function');                        // 限流观测那一层照包（SDK 自己重试时的 429 只有这里看得见）
      let hits = 0;
      (globalThis as any).fetch = async () => { hits++; return new Response('{}', { status: 200 }); };
      await wrapped('http://unit.test/v1/x', { method: 'POST' });
      expect(hits).toBe(1);                                           // 里面就是此刻的全局 fetch，请求原样转交
      expect((client as any).provider.extra).toBeUndefined();
    } finally {
      (globalThis as any).fetch = real;
      spy.mockRestore();
    }
  });

  it('启动路径：当前生效的配置带证书与额外字段 → 新建的客户端一开始就带着（不靠事后重配）', () => {
    const target = listAll().find(p => p.name === '接口建的自建端点·改名')!;
    expect(target.caCert).toBe(TEST_CERT_PEM); // 前提：这条配置确实带证书
    activateLlmConfig(target.profileId);
    const spy = vi.spyOn(OpenAICompatProvider as any, 'clientOptions');
    try {
      const client = new LLMClient();
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy.mock.calls[0][0]).toMatchObject({ baseUrl: BASE.baseUrl, model: BASE.model, caCert: TEST_CERT_PEM });
      expect(typeof spy.mock.results[0].value.fetch).toBe('function');
      expect((client as any).provider.extra).toEqual(EXTRA);
    } finally {
      spy.mockRestore();
    }
  });
});
