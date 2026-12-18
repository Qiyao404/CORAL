import type { Migration } from '../migrate.js';

/**
 * 007 — 模型配置的两个可选字段（自建模型服务用）
 *
 * 背景：接入私有部署的模型服务（自签证书、带思考档位的兼容端点）需要两样东西——
 * 该端点自己的 CA 证书（信任它、保留主机名校验），以及随请求带上的额外请求体字段（思考档位 / 思考预算）。
 * 方案：两列都可空，老配置不受影响（读到 NULL 就当没有）。
 * 注意：llm_profiles 的写入用的是 INSERT OR REPLACE（整行替换），所以存储层的新列必须与这里同步加上。
 */
export default {
  version: 7,
  name: 'llm-profile-extra-fields',
  statements: [
    `ALTER TABLE llm_profiles ADD COLUMN ca_cert TEXT`,
    `ALTER TABLE llm_profiles ADD COLUMN extra_json TEXT`,
  ],
} satisfies Migration;
