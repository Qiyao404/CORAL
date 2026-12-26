# 变异验证报告

- 生成时间：2026-12-26T10:25:55.382Z
- 基于的提交：2c3d186（工作区里可以带有未提交的改动）
- 清单：scripts/mutations.json

```
变异验证：6 条（清单：scripts/mutations.json）
· 基线（packages/web：src/pages/__tests__/chat-markdown.test.tsx）…
  全绿，15 条
  ✓ markdown-glyph-delay：红了 1 条，必须红的都在内
  ✓ typewriter-batch-unbounded：红了 2 条，必须红的都在内
  ✓ typewriter-lag-unbounded：红了 1 条，必须红的都在内
  ✓ typewriter-no-queue：红了 1 条，必须红的都在内
  ✓ typewriter-tail-extra-step：红了 1 条，必须红的都在内
  ✓ typewriter-first-delay-subtracted：红了 1 条，必须红的都在内

结果：杀死 6 / 存活 0 / 无效 0 / 共 6；还原后核对 6 个文件，哈希全部一致。
```
