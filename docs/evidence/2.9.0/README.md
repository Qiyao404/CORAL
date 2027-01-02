# 2.9.0（2027-01-01~02）的证据：读资料与写文件

读资料的统一入口 `file_read`（Word、Excel、PowerPoint、压缩包、老版 Office 文档、PDF 文字层、文本、图片）、Word 的结构化读写与模板、写 Excel 与 CSV 的工具、写文本工具的护栏、随仓库带的解析库（pypdf / xlrd）、视觉模型通道、老版 Word / PowerPoint 的简化解析、写 PPT / PDF 的工具。样本由 `scripts/make-doc-fixtures.py` 生成（纯标准库、逐字节确定）。

## 这一版目录里有什么

- `screenshots/`：真实页面截图，1440 宽，演示模式的临时实例，不含任何私人数据。
  - `preview-xlsx-zh.png`、`preview-xlsx-en.png`：对话里上传 Excel 附件后点开的预览面板。两张表（含一张隐藏表）、公式与当前值、合并单元格的标注都在；中英各一。
  - `preview-docx-zh.png`、`preview-docx-en.png`：Word 附件的预览面板。标题层级、多级列表、表格、代码块，页眉页脚、脚注、批注（带作者和锚定的原文）跟在正文后；中英各一。
  - `docx-write-rendered-by-office.png`：把一份带标题、加粗、多级列表、表格、引用、代码块、图片的 Markdown 用 `docx_write` 写成 .docx，再用办公软件（无头模式转成 PDF）渲染出来的第一页。
  - `pptx-write-rendered-by-office.png`：用 `pptx_write` 从一份 Markdown 大纲写出的 .pptx（封面、带层级的要点、页内表格）经办公软件渲染的前三页。
  - `pdf-write-builtin-rendered.png`、`pdf-write-pymupdf-rendered.png`：同一份 Markdown 用 `pdf_write` 的标准库排法和 PyMuPDF 排法各出一份 PDF 的第一页。
  - `xlsx-write-rendered-by-office.png`：用 `xlsx_write` 写出的 .xlsx（表头、数字、日期、百分比、公式）经办公软件渲染出来的页面，公式已经算出了结果。
  - `docx-template-official-rendered-by-office.png`：公文模板写出的 Word 经办公软件渲染的第一页：标题居中、主送机关顶格、正文和小标题缩进两字、页码"— 1 —"在右下（这台机器没装小标宋，标题用的是替代字体）。
  - `docx-template-report-rendered-by-office.png`：报告模板写出的 Word 渲染出来的第一页：标题居中、正文缩进两字、页眉写着文档标题。
- `mutation-report.md`：这一段新增的变异（`scripts/mutations.json` 里 `docio-*` 开头的条目）的运行报告。第一批 40 条：初跑 39 条杀死 / 1 条无效（替换文本本身是语法错误，不算数），改对之后单独重跑变红；两遍都核对了文件还原。第二批 32 条（PDF 文字层、写 Excel、压缩包成员、读取上限、网页 PDF）与 4 条因实现改动而更新原文的条目：`mutation-report-p1.md`。第三批 19 条（给 Excel 用户的 CSV、老版 Office 文档转换、包里再往里看一层）与 4 条更新原文的旧条目：`mutation-report-p1b.md`，初跑杀死 18 / 存活 1（点名的用例只断言了文件不存在，分不出"工具不在集里"和"卡在审批上"），补上断言后重跑变红。第四批 50 条（解析库随仓库带、Word 模板、视觉模型通道；其中 4 条是给"图片输入"开关写的，开关去掉时一起删了）与 2 条更新原文的旧条目：`mutation-report-round2.md`，初跑杀死 47 / 存活 2（一条是本机装着同名库，工具级用例证明不了"靠的是随仓库带的那份"，补了 `python -S` 的隔离用例后变红；一条是清单里点名的用例标题抄错），改对之后重跑变红。第五批 27 条（老版 Word / PowerPoint 的解析、`pptx_write`、`pdf_write`、`fs_write` 的编码选项、工具注册）与 6 条更新原文的旧条目：`mutation-report-p3.md`，一遍过。

## 一次测量与一处围栏挑出来的事

| 段 | 内容 |
|---|---|
| 环境 | Windows、Node 22、Python 3.9；本机装有 PyMuPDF 和办公软件（这两样是可选项）；基于提交 920c91c 加本段改动 |
| 证实了什么 | 真实库只读量过（489 个任务）：`docx_read` 被拿去读 .xlsx / .pdf / .zip / .pptx 共 31 次，全部因"仅支持 .docx"失败；`fs_write` 写出过 .pdf / .xlsx / .docx 扩展名的纯文本文件。实验：未压缩的 PDF 前 8KB 没有 NUL，被 `fs_read` 当成文本；GBK 的 CSV 读出来是乱码 |
| 复现 | `npx tsx scripts/bench-docs.mts`（22 份样本的读取结构检查、8 次带参数的读、三段写入检查、三种 Word 模板、写 PPT / 写 PDF 各一遍）；`node scripts/smoke.mjs`（真实构建的服务：上传 Excel / Word / GBK 文本后预览回内容）；`python -S skills/_lib/office_text.py`（不加载本机任何已装的库，只靠随仓库带的 pypdf / xlrd 读 PDF 和老版 .xls，用例在 `file-read.test.ts` 里） |
| 契约 | 一个入口按文件头分派；Word 读出标题层级 / 列表 / 表格 / 批注脚注页眉页脚；压缩包里的 Word / Excel / PowerPoint / PDF 直接解析，包里套的包能读成员；装了可选的解析库时 PDF 按页给文字层，没有库、扫描件、加密件如实说明；老版 .xls / .doc / .ppt 直接读（标准库的解析；.doc / .ppt 是简化读取：正文、表格、页眉页脚、脚注 / 每页的文字块和备注，标题层级、列表编号、版式读不出），自带解析不认的结构才借办公软件转一次；Markdown 写成带样式表、编号定义、页脚页码的 .docx，可以选默认 / 报告 / 公文三种版式并逐项覆盖样式；Markdown 表格或 JSON 写成 .xlsx，给 Excel / WPS 用户的 CSV 带 BOM，Markdown 大纲写成 .pptx，Markdown 写成 PDF（办公软件 / PyMuPDF / 标准库三条路）；图片本身附给模型，端点拒绝图片时自动退回文字；`.docx` / `.xlsx` / `.pdf` 这类扩展名不接受纯文本写入 |
| 缺口 | 视觉模型通道没有量识别准确率，OCR 没有接；老版 .doc / .ppt 的解析样本是手写的最小文件和办公软件转出来的，真实用户手里的老文件没试过；`pdf_write` 标准库那条中文字体不内嵌；PDF 文字层靠随仓库带的 pypdf，加密件没有样本；Excel 硬上限 20000 行 / 1024 列；真实模型上"模型会不会自己选对工具"私下看过，结果不在这里发布 |

错误码围栏在收尾时挑出一件事，当场改掉：新加的错误码没登记进枚举，补登记并删掉两个已经没人用的旧码（REG-91）。

## 怎么重新生成

```bash
python scripts/make-doc-fixtures.py <任意临时目录>   # 只生成样本（22 份，含手写的最小 .xls / .doc / .ppt）
npx tsx scripts/bench-docs.mts                       # 自己生成样本到临时目录再跑
npm run build && node scripts/smoke.mjs              # 冒烟同样自带样本
```

## 不收什么

带本机路径、密钥形态、个人内容的东西；原始数据库和它的备份；演示数据；二进制文档样本。
