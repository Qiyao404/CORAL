import type { Migration } from '../migrate.js';

/**
 * 011 — web 钩子的两道护栏（B13）
 *
 *  · webhook_secret：钩子的验签密钥（NULL = 不验签，照旧"谁知道地址谁能触发"）。
 *    验签要用密钥本身算 HMAC，存的是明文——与本机库里其它凭据（模型配置的密钥）同一待遇：库只在用户自己的机器上，
 *    接口响应里一律不带它（只报 hasSecret）。
 *  · echo_window_sec：回声抑制窗口（秒；NULL = 不抑制，默认关 — 按钩子自愿开启）。
 */
export default {
  version: 11,
  name: 'webhook-guards',
  statements: [
    `ALTER TABLE schedules ADD COLUMN webhook_secret TEXT`,
    `ALTER TABLE schedules ADD COLUMN echo_window_sec INTEGER`,
  ],
} satisfies Migration;
