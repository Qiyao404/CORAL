# 变异验证报告：2.9.0 第五批（老版 Word / PowerPoint 的解析、pptx_write、pdf_write、fs_write 的编码选项、工具注册）

清单是 `scripts/mutations.json` 里 `docio-*` 开头的条目；运行方式 `npx tsx scripts/mutate.mts`。基于提交 920c91c 加2.9.0 的改动。

## 结论

- 27 条一遍过：杀死 27 / 存活 0 / 无效 0；还原后核对 27 个文件，哈希一致。
- 另有 6 条旧条目因为实现改动更新了原文（只读过滤那一行多了两个写工具、"图片输入"开关去掉后 file_read 的判定从"开了才附"改成"拒绝了才不附"、工具上下文那个标记），重跑：6 条全部变红。
- 第四批里给"图片输入"开关写的 4 条（模型配置、接口、存储那一列）随开关一起去掉了，清单里不再有。

## 第五批 27 条

```
```
变异验证：27 条（清单：<临时目录>/mutations-p2.json）
· 基线（packages/server：src/tools/__tests__/file-read.test.ts）…
  全绿，43 条
  ✓ docio-legacy-doc-pieces：红了 2 条，必须红的都在内
  ✓ docio-legacy-doc-encrypted：红了 1 条，必须红的都在内
  ✓ docio-legacy-doc-table-flags：红了 1 条，必须红的都在内
  ✓ docio-legacy-doc-extras：红了 2 条，必须红的都在内
  ✓ docio-legacy-ppt-notes：红了 1 条，必须红的都在内
  ✓ docio-legacy-ppt-directory：红了 2 条，必须红的都在内
  ✓ docio-legacy-dispatch：红了 3 条，必须红的都在内
  ✓ docio-legacy-fallback-note：红了 1 条，必须红的都在内
· 基线（packages/server：src/tools/__tests__/pptx-write.test.ts）…
  全绿，5 条
  ✓ docio-pptx-body-element：红了 2 条，必须红的都在内
  ✓ docio-pptx-bullets：红了 1 条，必须红的都在内
  ✓ docio-pptx-levels：红了 1 条，必须红的都在内
  ✓ docio-pptx-tables：红了 1 条，必须红的都在内
  ✓ docio-pptx-cover：红了 1 条，必须红的都在内
  ✓ docio-pptx-presentation-rels：红了 1 条，必须红的都在内
· 基线（packages/server：src/tools/__tests__/pdf-write.test.ts）…
  全绿，7 条
  ✓ docio-pdf-builtin-cjk：红了 1 条，必须红的都在内
  ✓ docio-pdf-builtin-paging：红了 1 条，必须红的都在内
  ✓ docio-pdf-builtin-footer：红了 1 条，必须红的都在内
  ✓ docio-pdf-builtin-table：红了 1 条，必须红的都在内
  ✓ docio-pdf-engine-order：红了 1 条，必须红的都在内
  ✓ docio-pdf-fallback-errors：红了 1 条，必须红的都在内
· 基线（packages/server：src/tools/__tests__/fs-tools.test.ts）…
  全绿，20 条
  ✓ docio-write-text-bom：红了 2 条，必须红的都在内
  ✓ docio-write-text-newline：红了 2 条，必须红的都在内
  ✓ docio-fswrite-encoding-guard：红了 2 条，必须红的都在内
  ✓ docio-fswrite-encoding-route：红了 4 条，必须红的都在内
  ✓ docio-fswrite-pdf-hint：红了 1 条，必须红的都在内
· 基线（packages/server：src/kernel/__tests__/run-workspace-approval.test.ts）…
  全绿，24 条
  ✓ docio-run-engine-readonly-pptx：红了 1 条，必须红的都在内
· 基线（packages/server：src/tools/__tests__/alias.test.ts）…
  全绿，9 条
  ✓ docio-alias-pptx：红了 1 条，必须红的都在内

结果：杀死 27 / 存活 0 / 无效 0 / 共 27；还原后核对 27 个文件，哈希全部一致。
```
```

## 更新原文的 6 条旧条目

```
```
变异验证：6 条（清单：scripts/mutations.json）
· 基线（packages/server：src/kernel/__tests__/run-workspace-approval.test.ts）…
  全绿，24 条
  ✓ docio-run-engine-readonly-xlsx：红了 1 条，必须红的都在内
  ✓ docio-csv-readonly：红了 1 条，必须红的都在内
· 基线（packages/server：src/kernel/__tests__/agent-loop-images.test.ts）…
  全绿，4 条
  ✓ vision-loop-tool-flag：红了 1 条，必须红的都在内
· 基线（packages/server：src/tools/__tests__/file-read.test.ts）…
  全绿，43 条
  ✓ vision-fileread-attach-flag：红了 1 条，必须红的都在内
  ✓ vision-fileread-render-flag：红了 1 条，必须红的都在内
  ✓ vision-makectx-flag：红了 4 条，必须红的都在内

结果：杀死 6 / 存活 0 / 无效 0 / 共 6；还原后核对 6 个文件，哈希全部一致。
```
```
