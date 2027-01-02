---
name: pdf-reader
version: "1.1.0"
description: "PDF 读取怎么做：工作区里有 .pdf、或网页返回 PDF 时使用。读文字直接用内置工具 file_read（按页提取文字层，可选页码、可带密码）或 http_fetch（网上的 PDF 直接提取）；这份说明讲页码选择、加密、扫描件、多栏排版各自怎么办。"
domain: tools
capabilities:
  - pdf_text_extraction
  - document_parsing

input_schema:
  type: object
  required: [path]
  properties:
    path:
      type: string
      description: "PDF 文件路径（工作区内相对路径）；在压缩包里就写 包.zip/文件.pdf"
    pages:
      type: string
      description: "页码范围（如 '1-5'、'10-'），可省略"
    password:
      type: string
      description: "加密 PDF 的密码（用户给过才填）"

output_schema:
  type: object
  properties:
    text:
      type: string

execution_mode: llm_only
cost_level: low
status: stable
tags: [PDF, 文档, 工具]
---

# PDF 读取（PDF Reader）

平台自己就能读 PDF 的文字层，直接用内置工具，不要绕路。

## 怎么读

1. **工作区里的 PDF**：调 `file_read`，`path` 给文件路径。结果按页给文字（`## 第 N 页`），并说明总页数、这次读了几页、哪几页没有文字。
   - 只要几页：加 `pages`，如 `"1-5"`、`"10-"`。默认每次最多 50 页，后面的按结果里的提示接着读。
   - 加密的：用户给过密码就加 `password`；没给就告诉用户需要密码，不要猜。
   - 在压缩包里：`path` 直接写 `包.zip/文件.pdf`，或者用 `entry` 给成员名，会直接解析，不用先解压。
2. **网上的 PDF**：直接 `http_fetch` 这个地址，会在内存里按页提取文字层（同样可以传 `pages`），不用先下载。
3. 用户明确要把 PDF 存成文件：在可写工作区里用 `shell_run` 执行 `curl -L -o 文件名.pdf "地址"`（需要审批）。

## 结果里的说明怎么处理

- **http_fetch 结果里的 `binary: true` 和 `binaryKind: "pdf"`**：说明拿回来的是 PDF 文件本身，文字在 `text` 里、页数等在 `pdf` 里；文字很长时只给开头，其余用结果里的 `evidence_read` 翻页。
- **"没有找到能读 PDF 文字的解析库"**（正常不会发生：解析库随仓库带，在 `skills/_lib/vendor`）：照原话告诉用户，先确认仓库拉完整了，再按结果里给的命令补装（`pip install pypdf`）；`coral doctor` 里也看得到这一项。不要换别的办法硬读。
- **"第 N 页几乎没有文字"**：那是扫描件或纯图片页，没有文字层，哪个库都读不出来。如实告诉用户哪几页读不了，需要 OCR 或文字版。
- **多栏、表格、脚注混排**：提取出的文字顺序可能和阅读顺序不一样，数字和表头容易错位。引用之前对照前后页核对；没把握就说明"提取顺序可能有误"。
- **加密**：结果会说需要密码。用户没给密码时不要试图绕过。

## 不要做的事

- 不要用 code-exec 读文件：沙箱不允许读写文件，`open()` 会直接被拒。
- 不要对本地文件用 http_fetch 或 curl：那是给网址用的。
- 不要根据文件名或常识猜内容；读不到就说读不到。
