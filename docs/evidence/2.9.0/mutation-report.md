# 变异验证报告

- 生成时间：2027-01-01T13:59:38.486Z
- 基于的提交：920c91c（工作区里可以带有未提交的改动）
- 清单：scripts/mutations.json 中的 40 条 docio-* 条目（首次单独成表运行，之后并入清单）

```
变异验证：40 条（清单：scripts/mutations.json 中的 40 条 docio-* 条目（首次单独成表运行，之后并入清单））
· 基线（packages/server：src/tools/__tests__/docx.test.ts src/tools/__tests__/file-read.test.ts）…
  全绿，18 条
  ✓ docio-docx-heading-by-name：红了 2 条，必须红的都在内
  ✓ docio-docx-heading-by-outline：红了 2 条，必须红的都在内
  ✓ docio-docx-list-from-style：红了 1 条，必须红的都在内
  ✓ docio-docx-numbering-override：红了 2 条，必须红的都在内
  ✓ docio-docx-gridspan：红了 2 条，必须红的都在内
  ✓ docio-docx-comment-anchor：红了 2 条，必须红的都在内
· 基线（packages/server：src/tools/__tests__/docx.test.ts）…
  全绿，7 条
  ✓ docio-docx-code-indent：红了 1 条，必须红的都在内
  ✓ docio-docx-image-placeholder：红了 1 条，必须红的都在内
  ✓ docio-docx-write-styles-part：红了 1 条，必须红的都在内
  ✓ docio-docx-write-numbering-part：红了 1 条，必须红的都在内
  ✓ docio-docx-write-header-bold：红了 1 条，必须红的都在内
  ✓ docio-docx-write-bold-run：红了 1 条，必须红的都在内
  ✓ docio-docx-write-empty-para：红了 1 条，必须红的都在内
  ✓ docio-docx-write-list-shared-instance：红了 1 条，必须红的都在内
· 基线（packages/server：src/tools/__tests__/file-read.test.ts）…
  全绿，11 条
  ✓ docio-xlsx-date：红了 1 条，必须红的都在内
  ✓ docio-xlsx-formula：红了 1 条，必须红的都在内
  ✓ docio-xlsx-hidden-mark：红了 9 条，必须红的都在内
  ✓ docio-zip-entry：红了 1 条，必须红的都在内
  ✓ docio-decode-gb18030：红了 1 条，必须红的都在内
  ✓ docio-pptx-notes：红了 1 条，必须红的都在内
  ✓ docio-pptx-bullets：红了 1 条，必须红的都在内
  ✓ docio-pdf-pages：红了 1 条，必须红的都在内
  ✓ docio-fake-ext-note：红了 1 条，必须红的都在内
· 基线（packages/server：src/tools/__tests__/fs-tools.test.ts）…
  全绿，16 条
  ✓ docio-fs-read-pdf-magic：红了 1 条，必须红的都在内
  ✓ docio-fs-read-utf16-bom：红了 1 条，必须红的都在内
  ✓ docio-fs-read-gbk-fallback：红了 1 条，必须红的都在内
  ✓ docio-fs-read-fake-ext-note：红了 1 条，必须红的都在内
  ✓ docio-fs-write-guard：红了 1 条，必须红的都在内
  ✓ docio-fs-write-guard-xlsx-hint：红了 1 条，必须红的都在内
  ✓ docio-fs-edit-binary-guard：红了 1 条，必须红的都在内
· 基线（packages/server：src/kernel/__tests__/gates.test.ts）…
  全绿，25 条
  ✓ docio-fact-gate-read-tools：红了 1 条，必须红的都在内
  ✓ docio-fact-gate-pdf-not-read：红了 1 条，必须红的都在内
  ? docio-fact-gate-reader-hint：无效——packages/server/src/kernel/__tests__/gates.test.ts：Transform failed with 1 error:
  ✓ docio-file-read-size-cap：红了 1 条，必须红的都在内
  ✓ docio-file-read-sheet-option：红了 1 条，必须红的都在内
  ✓ docio-compose-notes-in-text：红了 7 条，必须红的都在内
· 基线（packages/server：src/api/__tests__/workspace-file-preview.test.ts）…
  全绿，16 条
  ✓ docio-preview-office-exts：红了 1 条，必须红的都在内
  ✓ docio-preview-gbk-truncated：红了 1 条，必须红的都在内
· 基线（packages/server：src/tools/__tests__/alias.test.ts）…
  全绿，7 条
  ✓ docio-alias-excel-read：红了 1 条，必须红的都在内
· 基线（packages/server：src/tools/__tests__/registry.test.ts）…
  全绿，6 条
  ✓ docio-registry-file-read：红了 1 条，必须红的都在内

结果：杀死 39 / 存活 0 / 无效 1 / 共 40；还原后核对 40 个文件，哈希全部一致。
```

# 变异验证报告（更正无效条目后的重跑）

- 生成时间：2027-01-01（同日）
- 基于的提交：920c91c（工作区里可以带有未提交的改动）
- 清单：同上，只跑 `docio-fact-gate-reader-hint`

```
变异验证：1 条
· 基线（packages/server：src/kernel/__tests__/gates.test.ts）…
  全绿，25 条
  ✓ docio-fact-gate-reader-hint：红了 1 条，必须红的都在内

结果：杀死 1 / 存活 0 / 无效 0 / 共 1；还原后核对 1 个文件，哈希全部一致。
```
