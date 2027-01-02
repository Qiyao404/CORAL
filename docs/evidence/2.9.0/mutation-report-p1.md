# 变异验证报告

- 生成时间：2027-01-01T18:13:19.324Z
- 基于的提交：920c91c（工作区里可以带有未提交的改动）
- 清单：scripts/mutations.json 中的 32 条 docio-* 条目（第二批：PDF 文字层、写 Excel、压缩包成员、读取上限、网页 PDF）

```
变异验证：32 条（清单：scripts/mutations.json 中的 32 条 docio-* 条目（第二批：PDF 文字层、写 Excel、压缩包成员、读取上限、网页 PDF））
· 基线（packages/server：src/tools/__tests__/file-read.test.ts src/tools/__tests__/fetch-block-notes.test.ts）…
  全绿，37 条
  ✓ docio-pdf-backend-order：红了 3 条，必须红的都在内
  ✓ docio-pdf-pages-cap：红了 2 条，必须红的都在内
  ✓ docio-pdf-scanned-note：红了 2 条，必须红的都在内
· 基线（packages/server：src/tools/__tests__/file-read.test.ts）…
  全绿，22 条
  ✓ docio-pdf-no-lib-hint：红了 1 条，必须红的都在内
  ✓ docio-pdf-pages-param：红了 1 条，必须红的都在内
· 基线（packages/server：src/tools/__tests__/xlsx-write.test.ts）…
  全绿，5 条
  ✓ docio-xlsx-cell-number：红了 2 条，必须红的都在内
  ✗ docio-xlsx-cell-date：存活——这些仍然绿着：读回核对
  ✓ docio-xlsx-cell-percent：红了 2 条，必须红的都在内
  ✓ docio-xlsx-formula：红了 1 条，必须红的都在内
  ✓ docio-xlsx-leading-zero：红了 2 条，必须红的都在内
  ✓ docio-xlsx-header-style：红了 2 条，必须红的都在内
  ✓ docio-xlsx-freeze-header：红了 1 条，必须红的都在内
  ✓ docio-xlsx-autofilter：红了 1 条，必须红的都在内
  ✓ docio-xlsx-sheet-name-dedupe：红了 1 条，必须红的都在内
  ✓ docio-zip-member-dispatch：红了 5 条，必须红的都在内
  ✓ docio-zip-entry-case-insensitive：红了 1 条，必须红的都在内
  ✓ docio-office-raw-part：红了 1 条，必须红的都在内
  ✓ docio-xlsx-maxcols：红了 1 条，必须红的都在内
  ✓ docio-xlsx-startrow：红了 1 条，必须红的都在内
  ✓ docio-csv-startrow：红了 1 条，必须红的都在内
  ✓ docio-file-read-virtual-path：红了 1 条，必须红的都在内
  ✓ docio-file-read-clamp：红了 1 条，必须红的都在内
  ✓ docio-file-read-pdf-options：红了 1 条，必须红的都在内
· 基线（packages/server：src/tools/__tests__/fetch-block-notes.test.ts）…
  全绿，15 条
  ✓ docio-http-pdf-collect：红了 3 条，必须红的都在内
  ✓ docio-http-pdf-extract：红了 2 条，必须红的都在内
  ✓ docio-http-pdf-pages：红了 1 条，必须红的都在内
  ✓ docio-xlsx-tool-ext-guard：红了 1 条，必须红的都在内
· 基线（packages/server：src/kernel/__tests__/run-workspace-approval.test.ts）…
  全绿，22 条
  ✓ docio-run-engine-readonly-xlsx：红了 1 条，必须红的都在内
· 基线（packages/server：src/tools/__tests__/alias.test.ts）…
  全绿，8 条
  ✓ docio-alias-xlsx-write：红了 1 条，必须红的都在内
· 基线（packages/server：src/skill-runtime/__tests__/csv-insight-script.test.ts）…
  全绿，3 条
  ✓ docio-csv-insight-utf8-always：红了 1 条，必须红的都在内
  ✓ docio-csv-insight-cjk-check：红了 1 条，必须红的都在内
· 基线（packages/server：src/cli/__tests__/doctor-doclibs.test.ts）…
  全绿，5 条
  ✓ docio-doctor-doclibs-ok：红了 2 条，必须红的都在内

结果：杀死 31 / 存活 1 / 无效 0 / 共 32；还原后核对 32 个文件，哈希全部一致。
```

# 变异验证报告（更正点名过多之后的重跑）

- 生成时间：2027-01-02（同日）
- 基于的提交：920c91c（工作区里可以带有未提交的改动）
- 清单：同上，只跑 `docio-xlsx-cell-date`

```
变异验证：1 条
· 基线（packages/server：src/tools/__tests__/xlsx-write.test.ts）…
  全绿，5 条
  ✓ docio-xlsx-cell-date：红了 1 条，必须红的都在内

结果：杀死 1 / 存活 0 / 无效 0 / 共 1；还原后核对 1 个文件，哈希全部一致。
```

# 变异验证报告

- 生成时间：2027-01-01T18:15:22.692Z
- 基于的提交：920c91c（工作区里可以带有未提交的改动）
- 清单：scripts/mutations.json

```
变异验证：4 条（清单：scripts/mutations.json）
· 基线（packages/server：src/tools/__tests__/file-read.test.ts）…
  全绿，22 条
  ✓ docio-zip-entry：红了 5 条，必须红的都在内
  ✓ docio-pdf-pages：红了 1 条，必须红的都在内
· 基线（packages/server：src/tools/__tests__/fs-tools.test.ts）…
  全绿，16 条
  ✓ docio-fs-write-guard-xlsx-hint：红了 1 条，必须红的都在内
  ✓ docio-file-read-sheet-option：红了 1 条，必须红的都在内

结果：杀死 4 / 存活 0 / 无效 0 / 共 4；还原后核对 4 个文件，哈希全部一致。
```

另：第二批里 `docio-xlsx-write-formula`（写入侧的公式条目，最初和第一批的读取侧条目撞名、改名后并入清单）单独重跑一次：杀死 1 / 还原后核对一致。这一条只在屏幕上跑过，没有另存报告。
