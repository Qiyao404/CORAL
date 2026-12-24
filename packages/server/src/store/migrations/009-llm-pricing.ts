import type { Migration } from '../migrate.js';

/**
 * 009 — 费用估算（2026-12-23）
 *
 * 背景：runs.cost_usd 这一列从建库起就有，却从来没有代码往里写——用户想知道一个任务花了多少钱，只能自己拿 token 数去算。
 * 方案：
 *  · llm_profiles 加一列 price_json：用户填的单价（JSON：{ input, cachedInput?, output }，美元 / 百万 token）；NULL = 没填。
 *    老配置不受影响（读到 NULL 就当没填，任务照常跑、只是不算钱）；
 *  · runs 加一列 cost_priced：这个任务的 cost_usd 是不是真算出来的（0 = 没填单价，cost_usd 的 0 不代表"没花钱"）。
 * 注意：llm_profiles 的写入用的是 INSERT OR REPLACE（整行替换），所以存储层的新列必须与这里同步加上（同 007）。
 */
export default {
  version: 9,
  name: 'llm-pricing',
  statements: [
    `ALTER TABLE llm_profiles ADD COLUMN price_json TEXT`,
    `ALTER TABLE runs ADD COLUMN cost_priced INTEGER NOT NULL DEFAULT 0`,
  ],
} satisfies Migration;
