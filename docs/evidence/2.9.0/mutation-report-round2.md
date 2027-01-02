# 变异验证报告：2.9.0 第四批（解析库随仓库带、Word 模板、视觉模型通道）

清单是 `scripts/mutations.json` 里 `docio-*` / `vision-*` 开头的条目；运行方式 `npx tsx scripts/mutate.mts`。基于提交 920c91c 加2.9.0 的改动。

## 结论

- 第一遍 49 条：杀死 47 / 存活 2 / 无效 0。
- 存活的 `docio-vendor-path`（不把随仓库带的库目录放进搜索路径）：`.xls` 的用例照样绿，因为这台机器自己装着 xlrd，工具级用例证明不了"靠的是随仓库带的那份"。补了一条用 `python -S`（不加载本机任何已装的库）跑助手的隔离用例，重跑变红。
- 存活的 `docio-doctor-legacy-note`：清单里点名的用例标题抄错了一个字（"（本机一个库都没装）"的位置不对），手做这条变异时用例确实红；改对点名后重跑变红。
- 实现改动后原文跟着更新的 2 条旧条目（自检里解析库那一句、扫描页说明那一句）重跑：2 条全部变红。
- 公文模板后来补了"小标题也首行缩进"（渲染出来对照国标发现的），加 1 条变异，连同同一行的 2 条重跑：3 条全部变红。
- 每一遍都核对了文件还原（哈希一致）。

## 第一遍：49 条一起跑

```
```
变异验证：49 条（清单：<临时目录>/mutations-vendor-tpl-vision.json）
· 基线（packages/server：src/tools/__tests__/file-read.test.ts）…
  全绿，37 条
  ✗ docio-vendor-path：存活——这些仍然绿着：.xls：随仓库带的 xlrd 直接读
  ✓ docio-pdf-backend-source：红了 1 条，必须红的都在内
  ✓ docio-xls-dispatch：红了 3 条，必须红的都在内
  ✓ docio-xls-date：红了 1 条，必须红的都在内
  ✓ docio-xls-hidden：红了 1 条，必须红的都在内
  ✓ docio-xls-error-text：红了 2 条，必须红的都在内
· 基线（packages/server：src/cli/__tests__/doctor-doclibs.test.ts）…
  全绿，7 条
  ✓ docio-python-version-ok：红了 1 条，必须红的都在内
  ✓ docio-probe-skip-old：红了 1 条，必须红的都在内
  ✓ docio-vendor-present：红了 1 条，必须红的都在内
  ✓ docio-doctor-no-lib-fix：红了 1 条，必须红的都在内
  ✗ docio-doctor-legacy-note：存活——这些仍然绿着：只靠随仓库带的 pypdf（本机一个库都没装）：通过
· 基线（packages/server：src/tools/__tests__/docx-templates.test.ts）…
  全绿，16 条
  ✓ docio-tpl-official-margins：红了 3 条，必须红的都在内
  ✓ docio-tpl-official-body：红了 3 条，必须红的都在内
  ✓ docio-tpl-first-line-indent：红了 3 条，必须红的都在内
  ✓ docio-tpl-title-align：红了 3 条，必须红的都在内
  ✓ docio-tpl-dash-page-numbers：红了 1 条，必须红的都在内
  ✓ docio-tpl-even-footer：红了 1 条，必须红的都在内
  ✓ docio-tpl-header-title：红了 1 条，必须红的都在内
  ✓ docio-tpl-override-margins：红了 2 条，必须红的都在内
  ✓ docio-tpl-reject-unknown-key：红了 8 条，必须红的都在内
  ✓ docio-tpl-reject-range：红了 6 条，必须红的都在内
  ✓ docio-tpl-reject-template：红了 9 条，必须红的都在内
  ✓ docio-tpl-addressee-flush：红了 1 条，必须红的都在内
  ✓ docio-tpl-table-no-indent：红了 1 条，必须红的都在内
  ✓ docio-tpl-page-numbers-off：红了 1 条，必须红的都在内
  ✓ docio-docx-tool-styles-guard：红了 1 条，必须红的都在内
  ✓ docio-docx-tool-template-passthrough：红了 15 条，必须红的都在内
· 基线（packages/server：src/providers/__tests__/image-parts.test.ts）…
  全绿，5 条
  ✓ vision-openai-tool-image：红了 2 条，必须红的都在内
  ✓ vision-openai-missing-note：红了 1 条，必须红的都在内
  ✓ vision-anthropic-tool-image：红了 1 条，必须红的都在内
· 基线（packages/server：src/kernel/__tests__/agent-loop-images.test.ts）…
  全绿，5 条
  ✓ vision-loop-tool-flag：红了 2 条，必须红的都在内
  ✓ vision-loop-stash-skip：红了 2 条，必须红的都在内
  ✓ vision-loop-outgoing：红了 2 条，必须红的都在内
  ✓ vision-loop-outgoing-skip：红了 2 条，必须红的都在内
  ✓ vision-loop-rejection-retry：红了 1 条，必须红的都在内
  ✓ vision-loop-rejection-narrow：红了 1 条，必须红的都在内
  ✓ vision-loop-rejection-drop：红了 1 条，必须红的都在内
  ✓ vision-loop-event：红了 1 条，必须红的都在内
  ✓ vision-fileread-attach-flag：红了 2 条，必须红的都在内
  ✓ vision-fileread-size-cap：红了 1 条，必须红的都在内
  ✓ vision-fileread-render-flag：红了 1 条，必须红的都在内
  ✓ vision-fileread-return-images：红了 2 条，必须红的都在内
  ✓ vision-makectx-flag：红了 3 条，必须红的都在内
· 基线（packages/server：src/services/__tests__/llm-config-images.test.ts）…
  全绿，4 条
  ✓ vision-config-default-off：红了 2 条，必须红的都在内
  ✓ vision-config-keep-on-omit：红了 3 条，必须红的都在内
  ✓ vision-config-persist：红了 4 条，必须红的都在内
  ✓ vision-config-route-boolean：红了 1 条，必须红的都在内
  ✓ vision-pdf-render-flag：红了 1 条，必须红的都在内
  ✓ vision-pdf-render-return：红了 1 条，必须红的都在内

结果：杀死 47 / 存活 2 / 无效 0 / 共 49；还原后核对 49 个文件，哈希全部一致。
```
```

## 补强之后重跑存活的两条

```
```
变异验证：2 条（清单：<临时目录>/mutations-vendor-tpl-vision.json）
· 基线（packages/server：src/tools/__tests__/file-read.test.ts）…
  全绿，38 条
  ✓ docio-vendor-path：红了 2 条，必须红的都在内
· 基线（packages/server：src/cli/__tests__/doctor-doclibs.test.ts）…
  全绿，7 条
  ✓ docio-doctor-legacy-note：红了 1 条，必须红的都在内

结果：杀死 2 / 存活 0 / 无效 0 / 共 2；还原后核对 2 个文件，哈希全部一致。
```
```

## 实现改动后原文跟着更新的 2 条旧条目

```
```
变异验证：1 条（清单：scripts/mutations.json）
· 基线（packages/server：src/cli/__tests__/doctor-doclibs.test.ts）…
  全绿，7 条
  ✓ docio-doctor-doclibs-ok：红了 3 条，必须红的都在内

结果：杀死 1 / 存活 0 / 无效 0 / 共 1；还原后核对 1 个文件，哈希全部一致。
```
```

```
```
变异验证：1 条（清单：scripts/mutations.json）
· 基线（packages/server：src/tools/__tests__/file-read.test.ts src/tools/__tests__/fetch-block-notes.test.ts）…
  全绿，53 条
  ✓ docio-pdf-scanned-note：红了 2 条，必须红的都在内

结果：杀死 1 / 存活 0 / 无效 0 / 共 1；还原后核对 1 个文件，哈希全部一致。
```
```

## 公文小标题缩进那一条，连同受它影响的 2 条

```
```
变异验证：3 条（清单：scripts/mutations.json）
· 基线（packages/server：src/tools/__tests__/docx-templates.test.ts）…
  全绿，16 条
  ✓ docio-tpl-first-line-indent：红了 3 条，必须红的都在内
  ✓ docio-tpl-title-align：红了 3 条，必须红的都在内
  ✓ docio-tpl-official-heading-indent：红了 1 条，必须红的都在内

结果：杀死 3 / 存活 0 / 无效 0 / 共 3；还原后核对 3 个文件，哈希全部一致。
```
```
