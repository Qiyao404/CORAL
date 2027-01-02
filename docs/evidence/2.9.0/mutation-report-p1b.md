# 变异验证报告：2.9.0 第三批（给 Excel 用户的 CSV、老版 Office 文档转换、包里再往里看一层）

清单是 `scripts/mutations.json` 里 `docio-*` 开头的条目；运行方式 `npx tsx scripts/mutate.mts`。基于提交 920c91c 加2.9.0 的改动。

## 结论

- 第一遍 19 条：杀死 18 / 存活 1 / 无效 0。存活的是 `docio-csv-readonly`（只读工作区也把 `csv_write` 提供给模型）：点名的用例只断言了"文件不存在"，而"工具不在集里"和"卡在审批上"都不会落盘，分不出来。
- 补强：给那条用例加两条断言（工具结果含 `TOOL_NOT_FOUND`、没有审批事件），重跑这一条变红。
- 实现改动后原文跟着更新的 4 条旧条目（只读过滤那一行多了 `csv_write`、`fs_write` 拦 Excel 的提示多了 CSV 的指引、成员分派那一行的变量名、别名用例的标题）重跑：4 条全部变红。
- 三遍都核对了文件还原（哈希一致）。

## 第一遍：19 条一起跑

```
```
变异验证：19 条（清单：<临时目录>/mutations-p1b.json）
· 基线（packages/server：src/tools/__tests__/csv-write.test.ts src/kernel/__tests__/run-workspace-approval.test.ts）…
  全绿，29 条
  ✓ docio-csv-bom：红了 3 条，必须红的都在内
· 基线（packages/server：src/tools/__tests__/csv-write.test.ts）…
  全绿，6 条
  ✓ docio-csv-crlf：红了 1 条，必须红的都在内
  ✓ docio-csv-quoting：红了 1 条，必须红的都在内
  ✓ docio-csv-skipped-note：红了 1 条，必须红的都在内
· 基线（packages/server：src/tools/__tests__/file-read.test.ts）…
  全绿，28 条
  ✓ docio-legacy-header-check：红了 1 条，必须红的都在内
  ✓ docio-legacy-garbage-check：红了 1 条，必须红的都在内
  ✓ docio-legacy-converted-note：红了 1 条，必须红的都在内
  ✓ docio-legacy-no-converter-note：红了 1 条，必须红的都在内
  ✓ docio-zip-nested-part：红了 1 条，必须红的都在内
  ✓ docio-zip-member-path-split：红了 1 条，必须红的都在内
  ✓ docio-file-read-archive-entry-merge：红了 1 条，必须红的都在内
  ✓ docio-csv-tool-ext-guard：红了 1 条，必须红的都在内
· 基线（packages/server：src/kernel/__tests__/run-workspace-approval.test.ts）…
  全绿，23 条
  ✗ docio-csv-readonly：存活——这些仍然绿着：csv_write 也按档位走
· 基线（packages/server：src/tools/__tests__/alias.test.ts）…
  全绿，8 条
  ✓ docio-alias-csv：红了 1 条，必须红的都在内
  ✓ docio-legacy-locate-off：红了 1 条，必须红的都在内
  ✓ docio-legacy-locate-path：红了 1 条，必须红的都在内
  ✓ docio-office-helper-pass-converter：红了 2 条，必须红的都在内
· 基线（packages/server：src/cli/__tests__/doctor-doclibs.test.ts）…
  全绿，5 条
  ✓ docio-doctor-legacy-detail：红了 1 条，必须红的都在内
· 基线（packages/server：src/tools/__tests__/fs-tools.test.ts）…
  全绿，16 条
  ✓ docio-fs-write-guard-legacy：红了 1 条，必须红的都在内

结果：杀死 18 / 存活 1 / 无效 0 / 共 19；还原后核对 19 个文件，哈希全部一致。
```
```

## 补强之后重跑存活的那一条

```
```
变异验证：1 条（清单：<临时目录>/mutations-p1b.json）
· 基线（packages/server：src/kernel/__tests__/run-workspace-approval.test.ts）…
  全绿，23 条
  ✓ docio-csv-readonly：红了 1 条，必须红的都在内

结果：杀死 1 / 存活 0 / 无效 0 / 共 1；还原后核对 1 个文件，哈希全部一致。
```
```

## 实现改动后原文跟着更新的 4 条旧条目

```
```
变异验证：4 条（清单：scripts/mutations.json）
· 基线（packages/server：src/tools/__tests__/fs-tools.test.ts）…
  全绿，16 条
  ✓ docio-fs-write-guard-xlsx-hint：红了 1 条，必须红的都在内
· 基线（packages/server：src/tools/__tests__/file-read.test.ts）…
  全绿，28 条
  ✓ docio-zip-member-dispatch：红了 6 条，必须红的都在内
· 基线（packages/server：src/kernel/__tests__/run-workspace-approval.test.ts）…
  全绿，23 条
  ✓ docio-run-engine-readonly-xlsx：红了 1 条，必须红的都在内
· 基线（packages/server：src/tools/__tests__/alias.test.ts）…
  全绿，8 条
  ✓ docio-alias-xlsx-write：红了 1 条，必须红的都在内

结果：杀死 4 / 存活 0 / 无效 0 / 共 4；还原后核对 4 个文件，哈希全部一致。
```
```
