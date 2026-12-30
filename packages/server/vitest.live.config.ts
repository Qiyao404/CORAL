import { defineConfig } from 'vitest/config';

/**
 * 真实模型档（A11，2026-12-30）：`npm run test:live`。
 *
 * 这是"测试不碰真实网络"的唯一显式例外——只放"必须打到真端点才知道"的用例（流式分片、鉴权、用量回填）。
 *  · 不进 CI、不进 npm test：默认配置只认 *.test.ts，这里的文件以 .live.ts 结尾；
 *  · 没给凭据（LLM_BASE_URL / LLM_API_KEY / LLM_MODEL）整组跳过，不报红；
 *  · 不挂统一前置（它会把域名解析换成桩）——这一档就是要真的解析、真的连。
 * 桩测仍是主体：这一档替代不了它们，只是给"真端点到底通不通"一个能一条命令跑的答案。
 */
export default defineConfig({
  test: {
    include: ['src/live/**/*.live.ts'],
    environment: 'node',
    testTimeout: 120_000,
  },
});
