---
name: excel-writer
version: "1.1.0"
description: "Excel 生成怎么做：用户要 .xlsx 时用内置工具 xlsx_write（Markdown 表格或 JSON 写成真 Excel：多张表、表头样式、数字 / 日期 / 百分比 / 公式按类型写），读 Excel 用 file_read。这份说明讲输入怎么组织、哪些写法会变成哪种类型、什么情况该写 CSV。"
domain: tools
capabilities:
  - xlsx_generation
  - spreadsheet_export

input_schema:
  type: object
  required: [data, filename]
  properties:
    data:
      type: string
      description: "表格数据（JSON：{sheets:[{name, columns, rows}]}，或 Markdown 表格）"
    filename:
      type: string
      description: "输出文件名（如 report.xlsx）"

output_schema:
  type: object
  properties:
    path:
      type: string

execution_mode: llm_only
cost_level: low
status: stable
tags: [Excel, 表格, 导出]
---

# Excel 生成（Excel Writer）

写 Excel 用内置工具 `xlsx_write`，不要再想别的办法。

## 输入怎么给

- **Markdown**（最省事）：`# 标题` 或 `## 标题` 是表名，下面跟一个表格，第一行是表头。几个标题就是几张表。
- **JSON**（列很多、或者单元格里本来就有逗号 / 竖线时更稳）：`{"sheets":[{"name":"销售","columns":["门店","营收"],"rows":[["城东店",128.5]]}]}`。

## 哪些写法会变成哪种类型

- 数字 `128.5`、`1,234`（千分位的逗号会去掉）→ 数值，能直接求和
- 日期 `2026-12-01`、时间 `2026-12-01 23:59` → 日期格式
- 百分比 `12.5%` → 百分比格式（显示还是 12.5%）
- `TRUE` / `FALSE` → 布尔
- `=SUM(B2:B9)` → 公式，Excel 打开时计算
- 其余按文字；`007` 这种有前导零的也按文字，不会变成 7

表头自动加粗、带底色、冻结首行、开筛选；列宽按内容调。

## 什么时候不用它

- 用户要 CSV：给 Excel / WPS 用户（要双击打开看的）用 `csv_write`，带 BOM、换行和引号都按规范处理好；给程序读的用 `fs_write`，扩展名 `.csv`。
- `fs_write` 写不了 .xlsx（会被拦下）；code-exec 的沙箱不允许写文件，不要在那里生成。
- 图表、合并单元格、条件格式这类 `xlsx_write` 没有的功能：先把数据写成 .xlsx，再如实告诉用户哪些没做。

## 纪律

- 数字、日期逐字照抄来源，不做"合理化"改写；空格子留空，不要填 0。
- 写完用 `file_read` 读回前几行，核对行列数。
- 文件名按用户要求；没要求就用能说明内容的名字（如 `2026年第四季度销售.xlsx`）。
