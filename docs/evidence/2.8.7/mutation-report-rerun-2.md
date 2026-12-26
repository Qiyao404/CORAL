# 变异验证报告

- 生成时间：2026-12-25T17:03:54.479Z
- 基于的提交：2c3d186（工作区里可以带有未提交的改动）
- 清单：scripts/mutations.json

```
变异验证：10 条（清单：scripts/mutations.json）
· 基线（packages/server：src/__tests__/prove-tools.test.ts）…
  全绿，14 条
  ✓ mutate-judge-ignore-load-error：红了 1 条，必须红的都在内
  ✓ mutate-judge-ignore-survivor：红了 1 条，必须红的都在内
· 基线（packages/web：src/hooks/__tests__/run-ux.test.ts）…
  全绿，30 条
  ✓ web-ratelimit-thinking：红了 1 条，必须红的都在内
  ✓ web-cost-unpriced-as-zero：红了 1 条，必须红的都在内
  ✓ web-ratelimit-sdk-branch：红了 1 条，必须红的都在内
  ✓ web-evo-note-bad-payload：红了 1 条，必须红的都在内
· 基线（packages/web：src/pages/__tests__/dashboard-pending-decisions.test.tsx）…
  全绿，13 条
  ✓ web-pending-shows-when-empty：红了 1 条，必须红的都在内
  ✓ web-pending-hide-partial-only：红了 1 条，必须红的都在内
  ✓ web-pending-proposal-link：红了 1 条，必须红的都在内
  ✓ web-pending-question-link：红了 2 条，必须红的都在内

结果：杀死 10 / 存活 0 / 无效 0 / 共 10；还原后核对 10 个文件，哈希全部一致。
```
