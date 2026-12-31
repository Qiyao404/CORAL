import { nanoid } from 'nanoid';
import { platformConfig, DEFAULT_LLM_BASE_URL, DEFAULT_LLM_MODEL, DEFAULT_LLM_PROFILE_NAME } from './config.js';
import { llmConfigStore } from '../store/index.js';
import type { LLMConfigProfile } from '../types/index.js';
import { RESERVED_BODY_KEYS, assertCaCert } from '../providers/openai-compat.js';
import { normalizeLlmPricing } from './usage-cost.js';

/**
 * 校验并规范化“CA 证书”与“额外请求体字段”（自建模型服务用）：
 *  · caCert 必须是能解析的 PEM 证书——证书错了在保存时就报错，而不是等到第一次请求才失败
 *  · extraBody 必须是对象，且不能含运行时管理的字段（模型 / 消息 / 工具 / 流式开关……）
 * 两者都可省略：省略 = 保持原值；传 null / 空文本 = 清掉。
 */
export function normalizeLlmExtras(
  input: { caCert?: unknown; extraBody?: unknown },
  current: { caCert?: string | null; extraBody?: Record<string, unknown> | null } = {},
): { caCert: string | null; extraBody: Record<string, unknown> | null } {
  let caCert: string | null = current.caCert ?? null;
  if (input.caCert !== undefined) {
    const text = input.caCert === null ? '' : String(input.caCert).trim();
    caCert = text ? assertCaCert(text) : null;
  }
  let extraBody: Record<string, unknown> | null = current.extraBody ?? null;
  if (input.extraBody !== undefined) {
    const value = input.extraBody;
    if (value === null) {
      extraBody = null;
    } else if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('额外请求体字段必须是 JSON 对象');
    } else {
      const reserved = Object.keys(value).filter(key => RESERVED_BODY_KEYS.includes(key));
      if (reserved.length > 0) {
        throw new Error('额外请求体字段不能覆盖运行时管理的字段：' + reserved.join('、'));
      }
      extraBody = Object.keys(value).length > 0 ? { ...value } : null;
    }
  }
  return { caCert, extraBody };
}


interface SaveLlmConfigInput {
  profileId?: string;
  name: string;
  provider?: 'openai-compat' | 'anthropic';
  baseUrl: string;
  model: string;
  apiKey?: string;
  setActive?: boolean;
  /** 该端点自带的 CA 证书（PEM；可选）——省略 = 保持原值，null = 清掉 */
  caCert?: string | null;
  /** 随请求带上的额外请求体字段（可选）——省略 = 保持原值，null = 清掉 */
  extraBody?: Record<string, unknown> | null;
  /** 单价（可选，美元 / 百万 token；表单传来的是字符串）——省略 = 保持原值，null / 空 = 清掉。不合法 → 抛错 */
  pricing?: unknown;
}

const LEGACY_HOSTNAMES = ['api.siliconflow.cn'];

function nowIso(): string {
  return new Date().toISOString();
}

export function maskApiKey(apiKey: string): string {
  if (!apiKey) return '';
  if (apiKey.length <= 4) return '*'.repeat(apiKey.length);
  return apiKey.replace(/.(?=.{4})/g, '*');
}

function buildDefaultProfile(): LLMConfigProfile {
  const now = nowIso();
  return {
    profileId: nanoid(),
    name: platformConfig.llmProfileName || DEFAULT_LLM_PROFILE_NAME,
    provider: 'openai-compat',
    baseUrl: platformConfig.llmBaseUrl || DEFAULT_LLM_BASE_URL,
    apiKey: platformConfig.llmApiKey,
    model: platformConfig.llmModel || DEFAULT_LLM_MODEL,
    isActive: true,
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * v1.1.0 启动迁移：
 *  · 若不存在任何配置 → 写入默认（来自 .env 的 dashscope coding · kimi-k2.5）
 *  · 若已有配置但全部是旧 SiliconFlow（v1.0.0 留下）→ 追加新 dashscope 配置并设为 active；
 *    旧配置保留不动（用户可手动激活回去）
 *  · 若已有 dashscope coding 配置 → 不重复添加
 *  · 若没有任何 active → 选最新更新时间设为 active
 */
export function ensureLlmConfigsInitialized(): void {
  const all = llmConfigStore.getAll();
  if (all.length === 0) {
    llmConfigStore.insert(buildDefaultProfile());
    return;
  }

  const hasActive = all.some(p => p.isActive);
  const desiredBase = (platformConfig.llmBaseUrl || DEFAULT_LLM_BASE_URL).trim();
  const desiredModel = (platformConfig.llmModel || DEFAULT_LLM_MODEL).trim();

  // 先检查是否已存在相同 baseUrl + model 的配置
  const desiredAlready = all.find(p =>
    p.baseUrl.trim() === desiredBase && p.model.trim() === desiredModel
  );

  // 全部都是旧的 SiliconFlow？需要迁移
  const allLegacy = all.every(p => LEGACY_HOSTNAMES.some(h => p.baseUrl.includes(h)));

  if (allLegacy && !desiredAlready) {
    const now = nowIso();
    // 把旧配置全部置为 inactive
    for (const item of all) {
      if (item.isActive) {
        llmConfigStore.update(item.profileId, { isActive: false, updatedAt: now });
      }
    }
    // 写入新 dashscope 配置并设为 active
    const fresh: LLMConfigProfile = {
      profileId: nanoid(),
      name: platformConfig.llmProfileName || DEFAULT_LLM_PROFILE_NAME,
      provider: 'openai-compat',
      baseUrl: desiredBase,
      apiKey: platformConfig.llmApiKey,
      model: desiredModel,
      isActive: true,
      createdAt: now,
      updatedAt: now,
    };
    llmConfigStore.insert(fresh);
    console.log(`[LLM 迁移] 检测到旧 SiliconFlow 配置，已自动加入 ${fresh.name} 并设为生效`);
    return;
  }

  if (!hasActive) {
    const latest = [...all].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
    llmConfigStore.update(latest.profileId, { isActive: true, updatedAt: nowIso() });
  }
}

export function getActiveLlmConfig(): LLMConfigProfile {
  ensureLlmConfigsInitialized();
  const active = llmConfigStore.getAll().find(p => p.isActive);
  if (active) return active;
  const fallback = buildDefaultProfile();
  llmConfigStore.insert(fallback);
  return fallback;
}

export function listLlmConfigs(): Array<Omit<LLMConfigProfile, 'apiKey'> & { apiKeyMasked: string; hasApiKey: boolean }> {
  ensureLlmConfigsInitialized();
  return llmConfigStore
    .getAll()
    .sort((a, b) => Number(b.isActive) - Number(a.isActive) || b.updatedAt.localeCompare(a.updatedAt))
    .map(profile => ({
      profileId: profile.profileId,
      name: profile.name,
      provider: profile.provider ?? 'openai-compat',
      baseUrl: profile.baseUrl,
      model: profile.model,
      isActive: profile.isActive,
      createdAt: profile.createdAt,
      updatedAt: profile.updatedAt,
      apiKeyMasked: maskApiKey(profile.apiKey),
      hasApiKey: Boolean(profile.apiKey),
      // 证书是公开材料、额外字段是请求参数（不是机密）：原样返回，界面才能回显；apiKey 照旧脱敏
      ...(profile.caCert ? { caCert: profile.caCert } : {}),
      ...(profile.extraBody ? { extraBody: profile.extraBody } : {}),
      // 单价（迁移 009）：没填就是 null，界面据此显示"未设单价"
      pricing: profile.pricing ?? null,
    }));
}

/**
 * 模型路由用：按 profileId 取完整配置（含真实 apiKey — 仅服务端内部使用，不暴露给 API）。
 * listLlmConfigs 会脱敏 apiKey，模型路由需要真实 key 才能创建临时 LLM 客户端。
 */
export function getLlmConfigForRouting(profileId: string): LLMConfigProfile | null {
  ensureLlmConfigsInitialized();
  return llmConfigStore.getAll().find(p => p.profileId === profileId) ?? null;
}

export function saveLlmConfig(input: SaveLlmConfigInput): LLMConfigProfile {
  ensureLlmConfigsInitialized();
  const now = nowIso();

  if (input.profileId) {
    const existing = llmConfigStore.get(input.profileId);
    if (!existing) throw new Error('配置不存在');
    const nextApiKey = typeof input.apiKey === 'string' && input.apiKey.length > 0
      ? input.apiKey
      : existing.apiKey;
    // 先校验新字段：证书、额外字段或单价不合法时直接报错，原配置不动
    const extras = normalizeLlmExtras(input, existing);
    const updated = llmConfigStore.update(existing.profileId, {
      name: input.name,
      provider: input.provider ?? existing.provider,
      baseUrl: input.baseUrl,
      model: input.model,
      apiKey: nextApiKey,
      caCert: extras.caCert,
      extraBody: extras.extraBody,
      pricing: normalizeLlmPricing(input.pricing, existing.pricing),
      updatedAt: now,
    });
    if (!updated) throw new Error('配置保存失败');
    if (input.setActive) {
      return activateLlmConfig(updated.profileId);
    }
    return updated;
  }

  const profileId = nanoid();
  const all = llmConfigStore.getAll();
  const created: LLMConfigProfile = {
    profileId,
    name: input.name,
    provider: input.provider ?? 'openai-compat',
    baseUrl: input.baseUrl,
    model: input.model,
    apiKey: input.apiKey || '',
    ...normalizeLlmExtras(input),
    pricing: normalizeLlmPricing(input.pricing, null),
    isActive: all.length === 0 || Boolean(input.setActive),
    createdAt: now,
    updatedAt: now,
  };
  llmConfigStore.insert(created);

  if (created.isActive) {
    return activateLlmConfig(created.profileId);
  }
  return created;
}

export function activateLlmConfig(profileId: string): LLMConfigProfile {
  ensureLlmConfigsInitialized();
  const target = llmConfigStore.get(profileId);
  if (!target) throw new Error('配置不存在');

  const now = nowIso();
  for (const item of llmConfigStore.getAll()) {
    if (item.profileId !== profileId && item.isActive) {
      llmConfigStore.update(item.profileId, { isActive: false, updatedAt: now });
    }
  }

  const active = llmConfigStore.update(profileId, { isActive: true, updatedAt: now });
  if (!active) throw new Error('配置激活失败');
  return active;
}

export function deleteLlmConfig(profileId: string): { deletedId: string; nextActiveProfileId?: string } {
  ensureLlmConfigsInitialized();
  const all = llmConfigStore.getAll();
  if (all.length <= 1) throw new Error('至少保留一个配置');

  const target = llmConfigStore.get(profileId);
  if (!target) throw new Error('配置不存在');

  llmConfigStore.delete(profileId);

  if (!target.isActive) {
    return { deletedId: profileId };
  }

  const remaining = llmConfigStore.getAll().sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const next = remaining[0];
  if (!next) {
    return { deletedId: profileId };
  }
  const activated = activateLlmConfig(next.profileId);
  return { deletedId: profileId, nextActiveProfileId: activated.profileId };
}
