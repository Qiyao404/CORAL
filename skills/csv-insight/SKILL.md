---
name: csv-insight
version: "1.1.0"
description: "CSV 数据画像：行列/类型推断/数值范围/缺失值统计，生成 Markdown 报告；GBK、带 BOM 的 CSV 也能读。只想看表里的内容用内置工具 file_read"
domain: tools
capabilities: []
input_schema:
  type: object
  required: ["path"]
  properties: {"path": {"type": "string", "description": "CSV 文件路径（相对工作区或绝对）"}}
output_schema: {"type": "object", "properties": {"md_path": {"type": "string"}, "rows": {"type": "number"}, "columns": {"type": "number"}, "encoding": {"type": "string"}}}
execution_mode: script
script_entry: scripts/main.mjs
script_runtime: node
script_timeout_ms: 120000
status: stable
tags: ["csv", "数据"]
source: builtin
---

# csv-insight

CSV 数据画像：行列/类型推断/数值范围/缺失值统计，生成 Markdown 报告。Node 零依赖脚本，进度协议（[CORAL_PROGRESS]）实时上报。

## 使用
- 对话模式：直接让 agent 调用 skill_csv-insight
- Graph 模式：节点引用 skill: csv-insight，输入按 schema 传
- 每次生成独立报告，保存在 CORAL_OUTPUT_DIR（绑工作区时即工作区目录）。`md_path` 为完整路径。
- 编码自动识别（UTF-8、带 BOM、UTF-16、GBK），报告和返回值里都写明用的是哪种；解不出的字节数大于 0 时会提示列名可能有乱码。
- 只想看表里的内容、或者要按行分段读：用内置工具 `file_read`，它会把 CSV 转成表格。

（M4-2 内置示范技能 — 展示 @coral/progress 协议与零依赖 Node 脚本范式）
