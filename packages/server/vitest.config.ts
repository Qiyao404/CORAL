import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // 默认 **/*.test.{ts,tsx} 之外，纳入 skills/_lib 的 .mjs 协议/抽取库测试
    include: ['src/**/*.test.ts', '../../skills/_lib/*.test.mjs'],
    // 统一前置：把出站检查用到的域名解析换成"都解析到公网地址"的桩（单测不碰真实 DNS）；
    // 顺带给没自设环境的测试兜一个临时数据目录
    setupFiles: ['src/test-setup.ts'],
    // 统一收尾：所有测试跑完后，清掉前置文件留下的临时数据目录（工作进程是被运行器直接结束的，自己删不了）。
    // vitest 5 没有单独的 globalTeardown 配置项：收尾函数写在 globalSetup 文件里（导出 teardown）
    globalSetup: ['src/test-teardown.ts'],
    environment: 'node',
  },
});
