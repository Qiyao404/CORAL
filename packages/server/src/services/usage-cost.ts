/**
 * 费用估算（2026-12-23）
 *
 * runs 表里一直有 cost_usd 一列，却从来没有代码往里写数。现在：模型配置里可以填单价，任务收尾时按全 run 的用量
 * 算一个估算值（kernel/run-engine.ts 落库、进 run.usage 事件）。
 *
 * 这里的两件事都是纯计算：
 *  · normalizeLlmPricing —— 校验并规范化用户填的单价（表单传来的是字符串）；
 *  · estimateCostUsd     —— 用量 × 单价。
 *
 * 单价是用户照着服务商的价目表手填的，和实际账单可能有出入（阶梯价、缓存写入门类、货币折算……），
 * 所以界面上处处叫"估算"；没填单价就不算——落 0 并标"未计价"，不把 0 说成"没花钱"。
 */

import type { TokenPricing } from '../types/index.js';

export type { TokenPricing };

function price(v: unknown): number | null {
  if (v === undefined || v === null) return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : Number.NaN;
  const text = String(v).trim();
  if (!text) return null;
  const n = Number(text);
  return Number.isFinite(n) ? n : Number.NaN;
}

/**
 * 校验并规范化单价。省略 = 保持原值；null / 空串 / 空对象 / 各项都空 = 清掉（返回 null）。
 * 输入价、输出价必填且 ≥ 0；缓存价可省略。不合法 → 抛错（调用方把它变成 400，原配置不动）。
 */
export function normalizeLlmPricing(input: unknown, current: TokenPricing | null | undefined): TokenPricing | null {
  if (input === undefined) return current ?? null;
  if (input === null || input === '' || input === undefined) return null;
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('单价要是一个对象：{ input, cachedInput?, output }（美元 / 百万 token）');
  }
  const raw = input as Record<string, unknown>;
  const inputPrice = price(raw.input);
  const cachedPrice = price(raw.cachedInput);
  const outputPrice = price(raw.output);
  if (inputPrice === null && cachedPrice === null && outputPrice === null) return null;   // 三项都空 = 清掉
  const bad = (n: number | null) => n === null || Number.isNaN(n) || n < 0;
  if (bad(inputPrice) || bad(outputPrice) || (cachedPrice !== null && bad(cachedPrice))) {
    throw new Error('单价要是大于等于 0 的数（美元 / 百万 token），输入价与输出价必填，缓存价可留空');
  }
  return {
    input: inputPrice!,
    ...(cachedPrice !== null ? { cachedInput: cachedPrice } : {}),
    output: outputPrice!,
  };
}

/**
 * 用量 × 单价 → 美元。没填单价 → null（"不知道"，不是 0）。
 * 缓存命中的那部分输入按缓存价算；缓存数比输入数还大时（不该出现的数据）最多按全部输入都命中算。
 */
export function estimateCostUsd(
  usage: { tokensIn: number; tokensOut: number; cachedTokens?: number },
  pricing: TokenPricing | null | undefined,
): number | null {
  if (!pricing) return null;
  const tokensIn = Math.max(0, usage.tokensIn || 0);
  const tokensOut = Math.max(0, usage.tokensOut || 0);
  const cached = Math.min(Math.max(usage.cachedTokens || 0, 0), tokensIn);
  const fresh = tokensIn - cached;
  const usd = (fresh * pricing.input + cached * (pricing.cachedInput ?? pricing.input) + tokensOut * pricing.output) / 1_000_000;
  return Number.isFinite(usd) ? usd : null;
}
