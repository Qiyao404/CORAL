# 变异验证报告

- 生成时间：2026-12-25T16:54:09.374Z
- 基于的提交：2c3d186（工作区里可以带有未提交的改动）
- 清单：scripts/mutations.json

```
变异验证：17 条（清单：scripts/mutations.json）
· 基线（packages/server：src/services/__tests__/data-dir-guard.test.ts）…
  全绿，16 条
  ✓ datadir-exists-always：红了 5 条，必须红的都在内
· 基线（packages/web：src/hooks/__tests__/run-ux.test.ts src/pages/__tests__/chat-undelivered-input.test.tsx）…
  全绿，33 条
  ✓ web-undelivered-no-trigger：红了 4 条，必须红的都在内
· 基线（packages/web：src/pages/__tests__/chat-undelivered-input.test.tsx）…
  全绿，3 条
  ✓ web-undelivered-no-restore：红了 2 条，必须红的都在内
· 基线（packages/web：src/hooks/__tests__/run-ux.test.ts）…
  全绿，30 条
  ✓ web-evo-note-needs-event：红了 1 条，必须红的都在内
· 基线（packages/server：src/services/__tests__/evolution-decision-reason.test.ts src/services/__tests__/evolution-invariants.test.ts）…
  全绿，20 条
  ✓ evo-adoption-not-written：红了 9 条，必须红的都在内
· 基线（packages/server：src/services/__tests__/memory-superseded.test.ts）…
  全绿，13 条
  ✓ mem-superseded-flag-dropped：红了 4 条，必须红的都在内
  ✓ mem-superseded-block-unbounded：红了 2 条，必须红的都在内
  ✓ mem-keep-always-block：红了 1 条，必须红的都在内
· 基线（packages/server：src/services/__tests__/trigger-heartbeat.test.ts src/api/__tests__/trigger-guards.test.ts）…
  全绿，12 条
  ✓ trigger-skip-logged-as-started：红了 2 条，必须红的都在内
· 基线（packages/server：src/api/__tests__/pending-overview.test.ts）…
  全绿，3 条
  ✓ triggers-exec-not-newest-first：红了 1 条，必须红的都在内
· 基线（packages/web：src/hooks/__tests__/run-ux.test.ts src/pages/__tests__/chat-evidence-preview.test.tsx）…
  全绿，35 条
  ✓ web-evidence-not-on-card：红了 6 条，必须红的都在内
  ✓ web-evidence-any-payload：红了 1 条，必须红的都在内
· 基线（packages/web：src/pages/__tests__/chat-evidence-preview.test.tsx）…
  全绿，5 条
  ✓ web-evidence-no-truncate-note：红了 1 条，必须红的都在内
· 基线（packages/server：src/__tests__/prove-tools.test.ts）…
  全绿，13 条
  ✓ mutate-save-wrong-root：红了 1 条，必须红的都在内
  ✓ mutate-save-flag-only：红了 1 条，必须红的都在内
  ✓ mutate-report-no-commit：红了 1 条，必须红的都在内
  ✓ mutate-report-drops-lines：红了 1 条，必须红的都在内

结果：杀死 17 / 存活 0 / 无效 0 / 共 17；还原后核对 17 个文件，哈希全部一致。
```
