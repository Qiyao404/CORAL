/**
 * 文档读写基准：npx tsx scripts/bench-docs.mts
 *
 * 对每个样本跑一遍 file_read，打印"类型 / 用时 / 读到了什么 / 结构对不对"；再按参数读几次（压缩包成员、翻页、看原始部件、PDF 选页）；
 * 最后跑"Markdown → docx_write → docx_read"和"Markdown → xlsx_write → file_read"两段往返比对。样本由 scripts/make-doc-fixtures.py 生成，
 * 不含任何真实资料。只用样本目录和一个临时目录：不碰真实数据目录、不联网、不连模型。
 *
 * 退出码：0 = 全部样本的结构检查通过；1 = 有样本没过。
 */
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const tmp = mkdtempSync(join(tmpdir(), 'coral-bench-docs-'));
const ws = join(tmp, 'ws');
// 样本现生成到临时目录（仓库不提交二进制文档样本；生成器纯标准库）
const FIXTURES = join(tmp, 'fixtures');
const isWin = process.platform === 'win32';
const python = process.env.PYTHON || (isWin ? 'python' : 'python3');
const gen = spawnSync(python, [join(ROOT, 'scripts', 'make-doc-fixtures.py'), FIXTURES], { encoding: 'utf-8', shell: isWin, env: { ...process.env, PYTHONUTF8: '1' } });
if (gen.status !== 0) {
  console.log(`文档样本生成失败（需要 Python ≥3.9）：${(gen.stderr || gen.stdout || '').slice(0, 300)}`);
  rmSync(tmp, { recursive: true, force: true });
  process.exit(2);
}
mkdirSync(ws, { recursive: true });
// 工具模块会经 services/config 读数据目录：先指到临时目录再加载（与测试的统一前置同一个做法）
process.env.DATABASE_PATH = join(tmp, 'bench.db');
process.env.MEMORY_DIR = join(tmp, 'memory');

const { makeToolContext } = await import('../packages/server/src/tools/types.js');
const { fileReadTool } = await import('../packages/server/src/tools/builtin/file-read.js');
const { xlsxWriteTool } = await import('../packages/server/src/tools/builtin/xlsx.js');
const { locateOfficeConverter } = await import('../packages/server/src/tools/builtin/office-helper.js');
const { csvWriteTool } = await import('../packages/server/src/tools/builtin/csv.js');
const { docxReadTool, docxWriteTool } = await import('../packages/server/src/tools/builtin/docx.js');
const { pptxWriteTool } = await import('../packages/server/src/tools/builtin/pptx.js');
const { pdfWriteTool } = await import('../packages/server/src/tools/builtin/pdf.js');
const ctx = () => makeToolContext({ workspaceDir: ws });

interface Expect { kind: string; markers?: string[]; anyMarkers?: string[]; encoding?: string; meta?: Record<string, unknown> }
const EXPECT: Record<string, Expect> = {
  'report.docx': {
    kind: 'docx',
    markers: ['# 2026 年第四季度经营简报', '## *重点地区*', '### 展望', '### 自定义小节', '- 华东：增长最快', '  - 深圳：略降', '1. 巩固存量', '  a) 续约', '三、第三项起数',
      '| 地区 | 营收（万元） | 同比 |', '| 合计 |  | 980 |', '**增长 12%**', '数据来源 (https://example.com/source)', '[批注0] “需要核对的数字” 李四：这个数字请再核对一次', '[^1] 数据口径见附注', '页眉：内部资料', '```\n  indented = True'],
    meta: { tables: 1, images: 'image1.png 4x4', revisions: '新增 1 / 删除 1' },
  },
  'sales.xlsx': {
    kind: 'xlsx',
    markers: ['| 门店 | 营收 | 日期 | 富文本单元格 |', '| 城东店 | 128.5 | 2026-12-01 12:00:00 | =B2*2 → 257 |', '| 内联文字 | TRUE | #DIV/0! | 42 |', '# Sheet：隐藏表（隐藏）', '合并单元格 1 处：A5:B5'],
    meta: { sheets: '2 张（1 张隐藏）' },
  },
  'slides.pptx': { kind: 'pptx', markers: ['## 第 1 页：第三季度回顾', '- 营收创新高', '| 指标 | 值 |', '| 完成率 | 100% |', '## 第 2 页：下一步', '备注：这是备注内容'], meta: { slides: '2 页（1 页带备注）' } },
  'bundle.zip': { kind: 'zip', markers: ['| README.txt | 51 |', '| data/a.csv | 8 |'], meta: { entries: '2 个成员' } },
  'pack.zip': { kind: 'zip', markers: ['| docs/sales.xlsx |', '可读的成员：docs/sales.xlsx、docs/report.pdf、docs/report.docx'], meta: { entries: '4 个成员' } },
  'wide.xlsx': { kind: 'xlsx', markers: ['| c1 | c2 |', '这张表有 70 列，只显示前 64 列；要更多用 maxCols 参数'], meta: { sheets: '1 张（70 列，默认只给 64 列）' } },
  'nested.zip': { kind: 'zip', markers: ['| inner/inner.zip |'], meta: { entries: '1 个成员（里面还套着一个包）' } },
  'gbk_notes.txt': { kind: 'text', markers: ['这是一段用 GBK 保存的中文说明。'], encoding: 'gb18030' },
  'gbk_sales.csv': { kind: 'text', markers: ['| 门店 | 营收 |', '| 城西店 | 96.2 |'], encoding: 'gb18030' },
  'bom_sales.csv': { kind: 'text', markers: ['| 门店 | 营收 |'], encoding: 'utf-8 (BOM)' },
  'utf16_notes.txt': { kind: 'text', markers: ['UTF-16 带BOM 的说明'], encoding: 'utf-16 (BOM)' },
  'notes.md': { kind: 'text', markers: ['# 说明', '第一段。'], encoding: 'utf-8' },
  'fake.docx': { kind: 'text', markers: ['这不是 Word 文件', '扩展名是 .docx'] },
  'report.pdf': { kind: 'pdf', markers: ['## 第 1 页', 'Quarterly Report', 'Café résumé: five stores, one closure.', '## 第 2 页', 'Appendix A: data sources', '第 3 页几乎没有文字'], meta: { pages: '3 页（1 页没有文字）' } },
  'mini.pdf': { kind: 'pdf', markers: ['第 1 页几乎没有文字'], meta: { pages: '1' } },
  'tiny.png': { kind: 'image', markers: ['4×4 像素'] },
  'legacy.xls': { kind: 'xlsx', markers: ['| 城东店 | 128.5 | 257 |', '# Sheet：隐藏表（隐藏）', '公式的原文读不出来'] },
  'legacy-min-encrypted.doc': { kind: 'ole', markers: ['密码'] },
  'legacy-min.doc': { kind: 'docx', markers: ['老版 Word 简报', '| 甲 | 乙 |', '| 丙 | 丁 |', '脚注一'], meta: { legacy: '.doc' } },
  'legacy-min.ppt': { kind: 'pptx', markers: ['第 1 页：第一页标题', '要点一', '备注：这是备注', '第 2 页：第二页标题'], meta: { slides: '2' } },
  'legacy.doc': { kind: 'ole', markers: ['不是有效的老版 Office 文件'], meta: { legacy: '.doc（只有签名，结构不合规）' } },
  'legacy-valid.doc': { kind: 'ole', anyMarkers: ['办公软件把它转成了一堆乱码', '办公软件没能从这个老版', '本机没找到能转换它的办公软件'], meta: { legacy: '.doc（文件头合规、没有内容）' } },
};

let failed = 0;
const rows: string[] = [];
const pad = (s: string, n: number) => s + ' '.repeat(Math.max(0, n - [...s].reduce((w, c) => w + (c.charCodeAt(0) > 0x2e7f ? 2 : 1), 0)));
for (const name of readdirSync(FIXTURES).sort()) {
  copyFileSync(join(FIXTURES, name), join(ws, name));
  const expect = EXPECT[name];
  const t0 = performance.now();
  const r = await fileReadTool.invoke({ path: name }, ctx());
  const ms = Math.round(performance.now() - t0);
  if (!expect) { rows.push(`${pad(name, 16)} 没有登记期望`); failed++; continue; }
  if (!r.ok) { rows.push(`${pad(name, 16)} ✗ 工具报错 ${r.error?.code}`); failed++; continue; }
  const d = r.data as any;
  const problems: string[] = [];
  // 提示（notes）与正文分开返回：两类标记分开找
  const hay = `${d.text}\n${(d.notes ?? []).join('\n')}`;
  if (d.kind !== expect.kind) problems.push(`类型 ${d.kind}≠${expect.kind}`);
  for (const m of expect.markers ?? []) if (!hay.includes(m)) problems.push(`缺「${m.slice(0, 24)}」`);
  if (expect.anyMarkers && !expect.anyMarkers.some(m => hay.includes(m))) problems.push(`缺（任一）「${expect.anyMarkers.join(' | ')}」`);
  if (expect.encoding && d.meta?.encoding !== expect.encoding) problems.push(`编码 ${d.meta?.encoding}≠${expect.encoding}`);
  if (expect.kind === 'text' && String(d.text).includes('\uFFFD')) problems.push('有乱码替换符');
  if (problems.length) failed++;
  const summary = expect.kind === 'docx' ? `${(String(d.text).match(/^#{1,6} /gm) ?? []).length} 个标题 / ${d.meta.tables} 张表 / ${(String(d.text).match(/^\s*(?:- |\d+\.|[a-z]\)|[一二三四五六七八九十]+、)/gm) ?? []).length} 个列表项 / ${(d.meta.comments ?? []).length} 条批注 / ${(d.meta.footnotes ?? []).length} 条脚注`
    : expect.kind === 'xlsx' ? `${d.meta.sheets.length} 张表（${d.meta.sheets.filter((s: any) => s.hidden).length} 张隐藏）/ ${d.meta.sheets.reduce((n: number, s: any) => n + s.rows, 0)} 行`
    : expect.kind === 'pptx' ? `${d.meta.slides} 页 / ${d.meta.notes} 页带备注`
    : expect.kind === 'zip' ? `${d.meta.entries} 个成员`
    : expect.kind === 'pdf' ? `页数 ${d.meta.pages ?? '未知'}`
    : expect.kind === 'image' ? `${d.meta.width}×${d.meta.height}`
    : `${String(d.text).length} 字符 / 编码 ${d.meta.encoding ?? '-'}`;
  rows.push(`${pad(name, 16)} ${pad(d.kind, 6)} ${String(ms).padStart(4)} ms  ${summary}${d.notes?.length ? `  备注：${d.notes.join('；').slice(0, 60)}` : ''}${problems.length ? `\n    ✗ ${problems.join('；')}` : '  ✓'}`);
}
console.log('读取（file_read）：');
for (const row of rows) console.log('  ' + row);

// 带参数读：压缩包成员、"包.zip/成员"写法、翻页与放宽列数、看 Office 文件的原始部件、PDF 选页
console.log('\n带参数读：');
const withOptions: Array<[string, Record<string, unknown>, string[]]> = [
  ['pack.zip', { entry: 'docs/sales.xlsx' }, ['| 门店 | 营收 | 日期 | 富文本单元格 |']],
  ['pack.zip', { entry: 'DOCS/REPORT.PDF' }, ['## 第 1 页', 'Quarterly Report']],
  ['pack.zip/docs/report.docx', {}, ['# 2026 年第四季度经营简报']],
  ['pack.zip/docs/sales.xlsx/xl/styles.xml', {}, ['<styleSheet', 'xl/styles.xml']],
  ['nested.zip/inner/inner.zip/a.txt', {}, ['内层文本']],
  ['wide.xlsx', { maxCols: 70, startRow: 3, maxRows: 2 }, ['| r3c70 |', '| r3c1 |', '| r4c1 |', '接着读用 startRow=5']],
  ['sales.xlsx', { entry: 'xl/styles.xml' }, ['<styleSheet', '原始部件']],
  ['report.pdf', { pages: '1' }, ['## 第 1 页', 'Quarterly Report']],
];
let optionFails = 0;
for (const [name, options, expected] of withOptions) {
  const r = await fileReadTool.invoke({ path: name, ...options }, ctx());
  const text = r.ok ? String((r.data as any).text ?? '') + ' ' + ((r.data as any).notes ?? []).join(' ') : ''; // 工具结果里的 text 是拼好的全文（正文 + 附加内容，或没有正文时的说明）；提示在 notes 里
  const missing = expected.filter(m => !text.includes(m));
  if (!r.ok || missing.length) optionFails++;
  const label = `${name}${Object.keys(options).length ? ' ' + JSON.stringify(options) : ''}`;
  console.log(`  ${label.padEnd(62)} ${r.ok ? (r.data as any).kind : 'ERROR'}${missing.length ? `  ✗ 缺「${missing.join('」「')}」` : '  ✓'}`);
}

// 写 Excel → 读回
const xlsxMd = ['# 销售', '| 门店 | 营收（万元） | 日期 | 同比 |', '|---|---:|---|---|', '| 城东店 | 128.5 | 2026-12-01 | 12.5% |', '| 合计 | =B2+B3 |  |  |'].join('\n');
const xw = await xlsxWriteTool.invoke({ path: 'bench.xlsx', content: xlsxMd }, ctx());
const xr = await fileReadTool.invoke({ path: 'bench.xlsx' }, ctx());
const xlsxMissing = !xw.ok || !xr.ok ? ['工具报错 ' + JSON.stringify(xw.error ?? xr.error)] : ['| 门店 | 营收（万元） | 日期 | 同比 |', '| 城东店 | 128.5 | 2026-12-01 | 12.5% |', '| 合计 | =B2+B3 |  |  |'].filter(m => !String((xr.data as any).text).includes(m));
if (xlsxMissing.length) failed++;
console.log(`\n写 Excel 往返（xlsx_write → file_read）：${xw.ok ? `${xw.data?.sheets} 张表、${xw.data?.rows} 行` : '✗ ' + JSON.stringify(xw.error)}；${xlsxMissing.length ? `✗ 缺「${xlsxMissing.join('」「')}」` : '✓ 表头、数字、日期、百分比、公式都在原来的格子里'}`);

// 写 CSV → 看字节
const cw = await csvWriteTool.invoke({ path: 'bench.csv', content: JSON.stringify({ columns: ['名称', '说明'], rows: [['甲', '含,逗号'], ['乙', '含"引号"和\n换行']] }) }, ctx());
const csvRaw = cw.ok ? readFileSync(join(ws, 'bench.csv')) : Buffer.alloc(0);
const csvChecks = [
  [...csvRaw.subarray(0, 3)].join(',') === '239,187,191', // EF BB BF
  csvRaw.toString('utf-8').includes('"含""引号""和\n换行"'),
  csvRaw.toString('utf-8').includes('\r\n'),
];
if (!cw.ok || csvChecks.some(ok => !ok)) failed++;
console.log(`写 CSV（csv_write）：${cw.ok ? `${cw.data?.rows} 行` : '✗ ' + JSON.stringify(cw.error)}；BOM ${csvChecks[0] ? '✓' : '✗'}、引号转义 ${csvChecks[1] ? '✓' : '✗'}、CRLF ${csvChecks[2] ? '✓' : '✗'}`);

// 写入往返：Markdown → docx_write → docx_read
const md = [
  '# 基准周报', '', '本周完成**核心模块**，*进度正常*。详见 [说明](https://example.com/docs)。', '', '## 一、进展', '',
  '1. 第一步', '2. 第二步', '   - 子项', '3. 第三步', '', '- 要点一', '- 要点二', '', '### 明细', '',
  '| 模块 | 状态 |', '|:-----|:----:|', '| 登录 | 完成 |', '| 支付 | 进行中 |', '', '> 引用。', '', '```', 'def f():', '    return 1', '```', '', '收尾。',
].join('\n');
const w = await docxWriteTool.invoke({ path: 'bench.docx', content: md }, ctx());
const t1 = performance.now();
const back = await docxReadTool.invoke({ path: 'bench.docx' }, ctx());
const readMs = Math.round(performance.now() - t1);
const RT = ['# 基准周报', '## 一、进展', '### 明细', '本周完成**核心模块**，*进度正常*。', '1. 第一步', '  - 子项', '3. 第三步', '- 要点一', '| 模块 | 状态 |', '| 支付 | 进行中 |', '说明 (https://example.com/docs)', '```\ndef f():\n    return 1\n```'];
if (!w.ok || !back.ok) { failed++; console.log(`\n写入往返：✗ 工具报错 ${w.error?.code ?? back.error?.code}`); }
else {
  const text = String((back.data as any).text);
  const missing = RT.filter(m => !text.includes(m));
  const wd = w.data as any;
  if (missing.length) failed++;
  console.log(`\n写入往返（docx_write → docx_read）：${wd.paragraphs} 段 / ${wd.tables} 张表 / ${wd.lists} 个列表 / 空段落 ${wd.empty}；读回用时 ${readMs} ms；${missing.length ? `✗ 缺「${missing.join('」「')}」` : '✓ 标题、加粗斜体、多级列表、表格、链接、代码块都在'}`);
  if (Number(wd.empty) !== 0) failed++;
}

// 三种 Word 模板（默认 / 报告 / 公文）：同一份 Markdown 出三种版式，结果里写明用的是哪个
const TEMPLATES = ['default', 'report', 'official'] as const;
const tplMd = '# 关于开展年度安全检查的通知\n\n各部门、各分公司：\n\n为进一步加强安全生产管理，现将有关事项通知如下。\n\n## 一、检查范围\n\n各部门所属办公场所。\n\n| 项目 | 负责人 |\n|---|---|\n| 消防 | 张三 |';
for (const template of TEMPLATES) {
  const w = await docxWriteTool.invoke({ path: `tpl-${template}.docx`, content: tplMd, template }, ctx());
  const okTpl = w.ok && (w.data as any).template === template && existsSync(join(ws, `tpl-${template}.docx`));
  if (!okTpl) { failed++; console.log(`\n模板 ${template}：✗ ${JSON.stringify(w.error ?? w.data).slice(0, 160)}`); }
}
const tplOfficial = (await docxWriteTool.invoke({ path: 'tpl-check.docx', content: tplMd, template: 'official', styles: { font: '仿宋' } }, ctx())).data as any;
const tplOk = tplOfficial?.style?.font === '仿宋' && tplOfficial?.style?.marginsCm?.top === 3.7;
if (!tplOk) { failed++; console.log(`\n模板覆盖：✗ ${JSON.stringify(tplOfficial).slice(0, 160)}`); }
console.log(`\n三种 Word 模板（默认 / 报告 / 公文）各生成一份：${TEMPLATES.every(t => existsSync(join(ws, `tpl-${t}.docx`))) ? '✓' : '✗'}；公文模板上只改正文字体：页边距照旧（3.7 / 2.6 / 3.5 / 2.8 厘米）${tplOk ? '✓' : '✗'}`);

// 写 PPT / 写 PDF（标准库那条路，任何机器都能出）→ 用自己的读取器读回
const pw = await pptxWriteTool.invoke({ path: 'bench.pptx', content: tplMd }, ctx());
const pwBack = pw.ok ? await fileReadTool.invoke({ path: 'bench.pptx' }, ctx()) : null;
const pwText = String((pwBack as any)?.data?.text ?? '');
const pwMissing = ['第 2 页：一、检查范围', '| 消防 | 张三 |'].filter(m => !pwText.includes(m));
if (!pw.ok || pwMissing.length) { failed++; console.log(`
写 PPT：✗ ${JSON.stringify(pw.error ?? pwMissing).slice(0, 160)}`); }
const pdfw = await pdfWriteTool.invoke({ path: 'bench.pdf', content: tplMd, engine: 'builtin' }, ctx());
const pdfBack = pdfw.ok ? await fileReadTool.invoke({ path: 'bench.pdf' }, ctx()) : null;
const pdfText = String((pdfBack as any)?.data?.text ?? '');
const pdfMissing = ['关于开展年度安全检查的通知', '张三'].filter(m => !pdfText.includes(m));
if (!pdfw.ok || pdfMissing.length) { failed++; console.log(`
写 PDF：✗ ${JSON.stringify(pdfw.error ?? pdfMissing).slice(0, 160)}`); }
console.log(`
写 PPT（pptx_write → file_read）：${(pw.data as any)?.slides} 页${pwMissing.length ? '，✗ 缺「' + pwMissing.join('」「') + '」' : '，✓ 页标题和表格都在'}；写 PDF（pdf_write 标准库 → file_read）：${(pdfw.data as any)?.pages} 页${pdfMissing.length ? '，✗ 缺「' + pdfMissing.join('」「') + '」' : '，✓ 标题和表格文字读得回'}`);

failed += optionFails;
rmSync(tmp, { recursive: true, force: true });
console.log(`\n基准结果：${Object.keys(EXPECT).length} 份样本 + ${withOptions.length} 次带参数读 + 三段写入检查 + 三种 Word 模板 + 写 PPT / 写 PDF 各一遍，${failed ? `${failed} 处没过` : '结构检查全部通过'}`);
process.exit(failed ? 1 : 0);
