import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';

// 每次读取都要拉起 Python 助手（一个用例里常常连着读四五次）：整套测试满载时会超过默认的 5 秒，按文件放宽
vi.setConfig({ testTimeout: 30_000 });
import { closeSync, copyFileSync, existsSync, readFileSync, mkdirSync, mkdtempSync, openSync, rmSync, truncateSync, writeFileSync } from 'fs';
import { spawnSync } from 'child_process';
import { tmpdir } from 'os';
import { join } from 'path';
import { pathToFileURL } from 'url';
import { fileReadTool, intOption, splitArchivePath } from '../builtin/file-read.js';
import { bundledPypdfPresent, detectPython, locateOfficeConverter, pdfTextExtractionAvailable } from '../builtin/office-helper.js';
import { platformConfig } from '../../services/config.js';
import { makeToolContext } from '../types.js';
import { ensureDocFixtures } from './make-fixtures.js';

/**
 * file_read：读资料的统一入口。样本由 scripts/make-doc-fixtures.py 在测试启动时生成（纯标准库、逐字节确定），
 * 故意做成真软件会写出来的样子：Word 的样式编号是数字、列表既有段落级也有样式级编号、
 * Excel 有共享字符串 / 日期格式 / 公式带缓存值 / 合并单元格 / 隐藏 sheet、压缩包里套着 Word / Excel / PDF。
 */
const tmp = mkdtempSync(join(tmpdir(), 'coral-fileread-'));
const ws = join(tmp, 'ws');
beforeAll(async () => {
  mkdirSync(ws, { recursive: true });
  await ensureDocFixtures(join(ws, 'docs'));
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const ctx = () => makeToolContext({ workspaceDir: ws });
const read = async (path: string, extra: Record<string, unknown> = {}) => {
  const r = await fileReadTool.invoke({ path, ...extra }, ctx());
  expect(r.ok, JSON.stringify(r.error)).toBe(true);
  return r.data as any;
};
const hasPdfLib = pdfTextExtractionAvailable();

describe('file_read — Excel（.xlsx）', () => {
  it('每张 sheet 一张表：共享字符串、公式带当前值、日期按格式还原；隐藏 sheet 标出，合并单元格进 meta', async () => {
    const d = await read('docs/sales.xlsx');
    expect(d.kind).toBe('xlsx');
    expect(d.meta.sheetCount).toBe(2); // 前提：样本确实有两张表
    expect(d.text).toContain('| 门店 | 营收 | 日期 | 富文本单元格 |');
    expect(d.text).toContain('| 城东店 | 128.5 | 2026-12-01 12:00:00 | =B2*2 → 257 |');
    expect(d.text).toContain('| 内联文字 | TRUE | #DIV/0! | 42 |');
    expect(d.text).toContain('# Sheet：隐藏表（隐藏）');
    expect(d.text).toContain('合并单元格 1 处：A5:B5');
    expect(d.meta.sheets.map((s: any) => s.hidden)).toEqual([false, true]);
    expect(d.meta.sheets[0].formulas).toBe(1);
    expect(d.meta.sheets[0].columns).toBe(4);
    expect(d.notes.join(' ')).toContain('共 2 个 sheet');
  });

  it('sheet 参数只读一张（名字或序号）；maxRows 截断时如实报告并给出下一页的起点', async () => {
    const byName = await read('docs/sales.xlsx', { sheet: '销售' });
    expect(byName.text).not.toContain('隐藏表');
    const byIndex = await read('docs/sales.xlsx', { sheet: 2 });
    expect(byIndex.text).toContain('| 城东店 | -7 |');
    expect(byIndex.text).not.toContain('营收');

    const cut = await read('docs/sales.xlsx', { sheet: '销售', maxRows: 2 });
    expect(cut.meta.sheets[0].truncated).toBe(true);
    expect(cut.text).toContain('这张表共 4 个有数据的行，这次显示 2 行；接着读用 startRow=3');
    expect(cut.text).toContain('门店');
    expect(cut.text).not.toContain('内联文字');
  });

  it('列数上限可调：默认 64 列并提示，maxCols 给够就不再截断', async () => {
    const d = await read('docs/wide.xlsx');
    expect(d.meta.sheets[0].columns).toBe(70); // 前提：样本确实有 70 列
    expect(d.meta.sheets[0].truncated).toBe(true);
    expect(d.text).toContain('这张表有 70 列，只显示前 64 列；要更多用 maxCols 参数');
    expect(d.text).not.toContain('| c70 |');

    const wide = await read('docs/wide.xlsx', { maxCols: 70 });
    expect(wide.meta.sheets[0].truncated).toBe(false);
    expect(wide.text).toContain('| c70 |');
  });

  it('startRow 从指定行读起，配合 maxRows 翻页', async () => {
    const d = await read('docs/wide.xlsx', { startRow: 3, maxRows: 2 });
    expect(d.meta.sheets[0].shownRows).toBe(2);
    expect(d.text).toContain('这张表共 12 个有数据的行，这次从第 3 行起显示 2 行；接着读用 startRow=5');
    expect(d.text).toContain('| r3c1 |');
    expect(d.text).toContain('| r4c1 |');
    expect(d.text).not.toContain('| r2c1 |');
  });

  it('Office 文件带 entry：看的是原始部件（排查格式问题用）；部件名不对时列出有哪些部件', async () => {
    const part = await read('docs/sales.xlsx', { entry: 'xl/styles.xml' });
    expect(part.kind).toBe('text');
    expect(part.text).toContain('<styleSheet');
    expect(part.text).toContain('yyyy\\-mm\\-dd');
    expect(part.notes.join(' ')).toContain('原始部件');

    const missing = await read('docs/sales.xlsx', { entry: 'nope.xml' });
    expect(missing.text).toContain('压缩包里没有 nope.xml');
    expect(missing.text).toContain('xl/worksheets/sheet1.xml');
  });
});

describe('file_read — PowerPoint（.pptx）', () => {
  it('每页一节：标题、项目符号、表格；备注跟在对应页后面', async () => {
    const d = await read('docs/slides.pptx');
    expect(d.kind).toBe('pptx');
    expect(d.meta).toEqual({ slides: 2, notes: 1 }); // 前提：样本两页、一页带备注
    expect(d.text).toContain('## 第 1 页：第三季度回顾');
    expect(d.text).toContain('- 营收创新高');
    expect(d.text).toContain('没有项目符号的一行');
    expect(d.text).toContain('| 指标 | 值 |');
    expect(d.text).toContain('| 完成率 | 100% |');
    expect(d.text).toContain('## 第 2 页：下一步');
    expect(d.text).toContain('推进二期');
    expect(d.text).toContain('备注：这是备注内容');
  });
});

describe('file_read — 压缩包（.zip）', () => {
  it('默认列目录并指出可读成员；entry 读一个文本成员；entry 不存在时如实说明', async () => {
    const list = await read('docs/bundle.zip');
    expect(list.kind).toBe('zip');
    expect(list.meta.entries).toBe(2);
    expect(list.text).toContain('| README.txt | 51 |');
    expect(list.text).toContain('| data/a.csv | 8 |');
    expect(list.notes.join(' ')).toContain('entry');

    const member = await read('docs/bundle.zip', { entry: 'data/a.csv' });
    expect(member.kind).toBe('text');
    expect(member.text).toBe('| a | b |\n| --- | --- |\n| 1 | 2 |'); // CSV 成员和普通 CSV 一样转成表
    expect(member.notes[0]).toContain('data/a.csv');

    const missing = await read('docs/bundle.zip', { entry: 'nope.txt' });
    expect(missing.text).toContain('压缩包里没有 nope.txt');
    expect(missing.text).toContain('README.txt');
  });

  it('成员是 Word / Excel / PDF 时直接解析，不用先解压；大小写和目录前缀不敏感', async () => {
    const list = await read('docs/pack.zip');
    expect(list.notes.join(' ')).toContain('可读的成员：docs/sales.xlsx'); // 前提：样本包里确实有这些成员

    const xlsx = await read('docs/pack.zip', { entry: 'docs/sales.xlsx' });
    expect(xlsx.kind).toBe('xlsx');
    expect(xlsx.text).toContain('| 门店 | 营收 | 日期 | 富文本单元格 |');
    expect(xlsx.notes[0]).toContain('docs/sales.xlsx');

    const loose = await read('docs/pack.zip', { entry: 'SALES.XLSX' });
    expect(loose.kind).toBe('xlsx');
    expect(loose.text).toContain('| 城东店 | 128.5 |');

    const docx = await read('docs/pack.zip', { entry: 'docs/report.docx' });
    expect(docx.kind).toBe('docx');
    expect(docx.text).toContain('# 2026 年第四季度经营简报');

    const text = await read('docs/pack.zip', { entry: 'README.txt' });
    expect(text.text).toBe('说明文件');
  });

  it('"包.zip/成员" 这种写法也认（模型很自然会这么写路径）', async () => {
    const d = await read('docs/pack.zip/docs/sales.xlsx');
    expect(d.kind).toBe('xlsx');
    expect(d.path).toBe('docs/pack.zip/docs/sales.xlsx');
    expect(d.text).toContain('| 门店 | 营收 | 日期 | 富文本单元格 |');
  });

  it('包里的 Excel 还能再往里看一层部件；包里套的包也能读成员（回归里模型就这么写过）', async () => {
    const byPath = await read('docs/pack.zip/docs/sales.xlsx/xl/styles.xml');
    expect(byPath.kind).toBe('text');
    expect(byPath.text).toContain('<styleSheet');
    expect(byPath.notes[0]).toContain('pack.zip');
    expect(byPath.notes[0]).toContain('docs/sales.xlsx');

    const byEntry = await read('docs/pack.zip/docs/sales.xlsx', { entry: 'xl/workbook.xml' });
    expect(byEntry.kind).toBe('text');
    expect(byEntry.text).toContain('<workbook');

    const combined = await read('docs/pack.zip', { entry: 'docs/sales.xlsx/xl/styles.xml' });
    expect(combined.text).toContain('<styleSheet');

    const missingPart = await read('docs/pack.zip/docs/sales.xlsx', { entry: 'nope.xml' });
    expect(missingPart.text).toContain('压缩包里没有 nope.xml'); // 找的是包里那张 Excel 的部件，不是包本身的成员
    expect(missingPart.text).toContain('xl/styles.xml'); // 并列出这张 Excel 有哪些部件

    const nested = await read('docs/nested.zip/inner/inner.zip/a.txt');
    expect(nested.kind).toBe('text');
    expect(nested.text).toBe('内层文本');
    const nestedList = await read('docs/nested.zip/inner/inner.zip');
    expect(nestedList.kind).toBe('zip');
    expect(nestedList.text).toContain('| a.txt |');
  });

  it('splitArchivePath：只认"压缩包 / Office 文件 + 斜杠 + 成员"，普通路径返回 null', () => {
    expect(splitArchivePath('docs/pack.zip/docs/sales.xlsx')).toEqual(['docs/pack.zip', 'docs/sales.xlsx']);
    expect(splitArchivePath('docs/pack.zip/docs/sales.xlsx/xl/styles.xml')).toEqual(['docs/pack.zip', 'docs/sales.xlsx/xl/styles.xml']); // 第一个 zip 之后的全是成员路径
    expect(splitArchivePath('a\\b.zip\\c.txt')).toEqual(['a\\b.zip', 'c.txt']);
    expect(splitArchivePath('docs/sales.xlsx')).toBeNull();
    expect(splitArchivePath('docs/notes.md')).toBeNull();
  });
});

describe('file_read — 文本编码', () => {
  it('GBK 文本与 CSV 不再乱码；BOM 不再泄漏到首列名；CSV 转成表并报告编码', async () => {
    const txt = await read('docs/gbk_notes.txt');
    expect(txt.kind).toBe('text');
    expect(txt.meta.encoding).toBe('gb18030');
    expect(txt.text).toContain('这是一段用 GBK 保存的中文说明。');
    expect(txt.text).toContain('第二行：营收 128.5 万元。');
    expect(txt.text).not.toContain('\uFFFD');

    const csv = await read('docs/gbk_sales.csv');
    expect(csv.meta.encoding).toBe('gb18030');
    expect(csv.text).toContain('| 门店 | 营收 |');
    expect(csv.text).toContain('| 城西店 | 96.2 |');
    expect(csv.meta.rows).toBe(3);

    const bom = await read('docs/bom_sales.csv');
    expect(bom.meta.encoding).toBe('utf-8 (BOM)');
    expect(bom.text.startsWith('| 门店 | 营收 |')).toBe(true);

    const utf16 = await read('docs/utf16_notes.txt');
    expect(utf16.kind).toBe('text');
    expect(utf16.text).toContain('UTF-16 带BOM 的说明');

    const plain = await read('docs/notes.md');
    expect(plain.meta.encoding).toBe('utf-8');
    expect(plain.text).toContain('第一段。');
  });

  it('CSV 也能用 startRow / maxRows 分段读', async () => {
    const d = await read('docs/gbk_sales.csv', { startRow: 3, maxRows: 1 });
    expect(d.text).toContain('| 城西店 | 96.2 |');
    expect(d.text).not.toContain('| 城东店 | 128.5 |');
  });
});

describe('file_read — PDF', () => {
  it.skipIf(!hasPdfLib)('文字层按页提取：总页数、页标记、非 ASCII 字符都对；pages 可只读一页；没有文字的页如实标出', async () => {
    const d = await read('docs/report.pdf');
    expect(d.kind).toBe('pdf');
    expect(d.meta.pages).toBe(3);
    expect(d.meta.readPages).toBe(3);
    expect(d.meta.backend).toMatch(/^(pymupdf|pypdf)$/);
    expect(d.text).toContain('## 第 1 页');
    expect(d.text).toContain('Quarterly Report');
    expect(d.text).toContain('Café résumé: five stores, one closure.');
    expect(d.text).toContain('## 第 2 页');
    expect(d.text).toContain('Appendix A: data sources');
    expect(d.meta.scannedPages).toEqual([3]);
    expect(d.notes.join(' ')).toContain('第 3 页几乎没有文字');

    const first = await read('docs/report.pdf', { pages: '1' });
    expect(first.meta.readPages).toBe(1);
    expect(first.text).not.toContain('## 第 2 页');
  });

  it.skipIf(!hasPdfLib)('压缩包里的 PDF 成员也按页提取', async () => {
    const d = await read('docs/pack.zip', { entry: 'docs/report.pdf' });
    expect(d.kind).toBe('pdf');
    expect(d.meta.pages).toBe(3);
    expect(d.text).toContain('Quarterly Report');
  });

  it('没有解析库（或被关掉）时如实说明并给安装命令，不编内容', async () => {
    const before = process.env.CORAL_PDF_BACKEND;
    process.env.CORAL_PDF_BACKEND = 'off';
    try {
      const d = await read('docs/report.pdf');
      expect(d.kind).toBe('pdf');
      expect(d.meta.pages).toBe(3); // 页数是看文件头估的，不依赖库
      expect(d.text).toContain('pip install pypdf');
      expect(d.text).not.toContain('Quarterly Report');
    } finally {
      if (before === undefined) delete process.env.CORAL_PDF_BACKEND; else process.env.CORAL_PDF_BACKEND = before;
    }
  });

  it('图片：kind=image，报告像素尺寸；没有特别说明时就把图片本身附给模型（功能常开）', async () => {
    const r = await fileReadTool.invoke({ path: 'docs/tiny.png' }, ctx());
    const d = r.data as any;
    expect(d.kind).toBe('image');
    expect(d.meta.width).toBe(4);
    expect(d.meta.height).toBe(4);
    expect(d.attached).toBe(true);
    expect(r.images).toHaveLength(1);
  });

  it('扩展名是 .docx 但内容是文本：按文本读出，并提示扩展名不对', async () => {
    const d = await read('docs/fake.docx');
    expect(d.kind).toBe('text');
    expect(d.text).toContain('这不是 Word 文件');
    expect(d.notes.join(' ')).toContain('扩展名是 .docx');
  });
});

describe('file_read — 图片（视觉模型通道）', () => {
  const python = detectPython();
  const hasFitz = !!python && spawnSync(python, ['-c', 'import fitz'], { stdio: 'ignore' }).status === 0;

  it('模型开了"支持图片"：图片本身附给模型（在 images 里，不进上下文文本），说明里写明已附', async () => {
    const r = await fileReadTool.invoke({ path: 'docs/tiny.png' }, makeToolContext({ workspaceDir: ws, modelSupportsImages: true }));
    expect(r.ok).toBe(true);
    const d = r.data as any;
    expect(d.kind).toBe('image');
    expect(d.attached).toBe(true);
    expect(d.text).toContain('4×4');
    expect(d.text).toContain('已把图片本身附给模型');
    expect(JSON.stringify(d)).not.toContain('iVBOR'); // 图片数据不进上下文文本
    expect(r.images).toHaveLength(1);
    expect(r.images![0]).toMatchObject({ name: 'tiny.png', mimeType: 'image/png' });
    expect(Buffer.from(r.images![0].dataBase64, 'base64').equals(readFileSync(join(ws, 'docs', 'tiny.png')))).toBe(true); // 和文件逐字节一样
  });

  it('这个任务里端点拒绝过图片（modelSupportsImages = false）：只报尺寸并说明原因；一张图都不读', async () => {
    const r = await fileReadTool.invoke({ path: 'docs/tiny.png' }, makeToolContext({ workspaceDir: ws, modelSupportsImages: false }));
    const d = r.data as any;
    expect(d.kind).toBe('image');
    expect(d.attached).toBeUndefined();
    expect(r.images).toBeUndefined();
    expect(d.text).toContain('4×4');
    expect(d.text).toContain('端点拒绝过图片');
    expect(d.text).toContain('文字版');
  });

  it('超过 5MB 的图片不附，并说清多大', async () => {
    const big = join(ws, 'docs', 'big.png');
    writeFileSync(big, Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(5 * 1024 * 1024)]));
    const r = await fileReadTool.invoke({ path: 'docs/big.png' }, makeToolContext({ workspaceDir: ws, modelSupportsImages: true }));
    expect(r.ok).toBe(true);
    expect((r.data as any).kind).toBe('image'); // 前提：按文件头认出是图片
    expect(r.images).toBeUndefined();
    expect((r.data as any).text).toContain('超过 5 MB');
  });

  it.skipIf(!hasFitz || process.env.CORAL_PDF_BACKEND === 'pypdf')('扫描页：模型能看图时，没有文字层的那一页渲染成图片附过去；模型不看图就不渲染', async () => { // 渲染要 PyMuPDF
    const seeing = await fileReadTool.invoke({ path: 'docs/report.pdf' }, makeToolContext({ workspaceDir: ws, modelSupportsImages: true }));
    expect((seeing.data as any).kind).toBe('pdf');
    expect((seeing.data as any).meta.scannedPages).toEqual([3]); // 前提：第 3 页确实没有文字层
    expect(seeing.images).toHaveLength(1);
    expect(seeing.images![0]).toMatchObject({ name: '第3页.png', mimeType: 'image/png' });
    expect((seeing.data as any).notes.join(' ')).toContain('已把 1 页按图片附给模型'); // PDF 有正文时提示留在 notes 里
    expect(JSON.stringify(seeing.data)).not.toContain('iVBOR');

    const blind = await fileReadTool.invoke({ path: 'docs/report.pdf' }, makeToolContext({ workspaceDir: ws, modelSupportsImages: false })); // 端点拒绝过图片的 run
    expect(blind.images).toBeUndefined();
    expect((blind.data as any).notes.join(' ')).not.toContain('按图片附给模型');
  });
});

describe('file_read — 解析库随仓库带（别人拉下仓库就能用）', () => {
  const soffice = locateOfficeConverter();

  it('前提：skills/_lib/vendor 里有 pypdf 和 xlrd 的源码与许可', () => {
    expect(bundledPypdfPresent()).toBe(true);
    const vendor = join(platformConfig.skillsDir, '_lib', 'vendor');
    for (const f of ['pypdf.LICENSE', 'xlrd.LICENSE', 'typing_extensions.LICENSE', 'README.md', join('xlrd', '__init__.py')]) {
      expect(existsSync(join(vendor, f)), f).toBe(true);
    }
  });

  it('PDF：不加载本机任何已装的库（python -S），只靠随仓库带的 pypdf 也读得出文字层', () => {
    const python = detectPython();
    expect(python, '前提：本机有 Python').toBeTruthy();
    const helper = join(platformConfig.skillsDir, '_lib', 'office_text.py');
    const r = spawnSync(python!, ['-S', helper], {
      input: JSON.stringify({ mode: 'read', path: join(ws, 'docs', 'report.pdf'), options: {} }),
      encoding: 'utf-8', env: { ...process.env, PYTHONUTF8: '1' }, shell: process.platform === 'win32',
    });
    expect(r.status, r.stderr ?? '').toBe(0);
    const d = JSON.parse(r.stdout.trim());
    expect(d.kind, JSON.stringify(d)).toBe('pdf'); // 前提：真的按 PDF 解析了
    expect(d.meta.backend).toBe('pypdf');
    expect(d.meta.backendFrom).toBe('bundled');
    expect(d.meta.pages).toBe(3);
    expect(d.markdown).toContain('Quarterly Report');
    expect(d.markdown).toContain('Appendix A: data sources');
  });

  it('.xls：不加载本机任何已装的库（python -S），只靠随仓库带的 xlrd 也读得出', () => {
    const python = detectPython();
    expect(python, '前提：本机有 Python').toBeTruthy();
    const helper = join(platformConfig.skillsDir, '_lib', 'office_text.py');
    const r = spawnSync(python!, ['-S', helper], {
      input: JSON.stringify({ mode: 'read', path: join(ws, 'docs', 'legacy.xls'), options: {} }),
      encoding: 'utf-8', env: { ...process.env, PYTHONUTF8: '1', CORAL_SOFFICE_PATH: 'off' }, shell: process.platform === 'win32',
    });
    expect(r.status, r.stderr ?? '').toBe(0);
    const d = JSON.parse(r.stdout.trim());
    expect(d.kind, JSON.stringify(d)).toBe('xlsx'); // 前提：真的按表格解析了
    expect(d.markdown).toContain('| 城东店 | 128.5 | 257 |');
    expect(d.markdown).toContain('# Sheet：隐藏表（隐藏）');
    expect(d.notes.join(' ')).not.toContain('办公软件');
  });

  it('.xls：随仓库带的 xlrd 直接读，不靠办公软件——文字、数字、布尔、错误值、隐藏表、合并单元格都对', async () => {
    const before = process.env.CORAL_SOFFICE_PATH;
    process.env.CORAL_SOFFICE_PATH = 'off'; // 前提：没有办公软件也要读出来
    try {
      const d = await read('docs/legacy.xls');
      expect(d.kind).toBe('xlsx');
      expect(d.text).toContain('| 门店 | 营收 | 日期 |');
      expect(d.text).toContain('| 城东店 | 128.5 | 257 |'); // 公式给的是算好的结果
      expect(d.text).toContain('| TRUE | #DIV/0! | 备注 |');
      expect(d.text).toContain('合并单元格 1 处：A3:B3');
      expect(d.text).toContain('# Sheet：隐藏表（隐藏）');
      expect(d.text).toContain('| 隐藏表的内容 |');
      expect(d.meta.sheets.map((s: any) => s.hidden)).toEqual([false, true]);
      expect(d.notes.join(' ')).toContain('公式的原文读不出来');
      expect(d.notes.join(' ')).not.toContain('办公软件');
    } finally {
      if (before === undefined) delete process.env.CORAL_SOFFICE_PATH; else process.env.CORAL_SOFFICE_PATH = before;
    }
  });

  it('.xls：翻页和放宽列数的参数同样管用，超了如实说', async () => {
    const cut = await read('docs/legacy.xls', { sheet: '销售', maxRows: 2, maxCols: 2 });
    expect(cut.meta.sheets[0].truncated).toBe(true);
    expect(cut.text).toContain('这张表共 3 个有数据的行，这次显示 2 行；接着读用 startRow=3');
    expect(cut.text).toContain('这张表有 3 列，只显示前 2 列');
    expect(cut.text).not.toContain('日期');
    expect(cut.text).not.toContain('隐藏表');
  });

  it.skipIf(!soffice)('真的老版 .xls（办公软件从新格式转出来的）：和按 .xlsx 读到的值一致', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coral-legacy-xls-'));
    try {
      const profile = join(dir, 'profile');
      mkdirSync(profile);
      const r = spawnSync(soffice!, ['--headless', '--norestore', '-env:UserInstallation=' + pathToFileURL(profile).href, '--convert-to', 'xls', '--outdir', dir, join(ws, 'docs', 'sales.xlsx')], { encoding: 'utf-8' });
      expect(r.status, r.stderr).toBe(0);
      expect(existsSync(join(dir, 'sales.xls'))).toBe(true); // 前提：真的造出了一个 .xls
      mkdirSync(join(ws, 'legacy'), { recursive: true });
      copyFileSync(join(dir, 'sales.xls'), join(ws, 'legacy', 'sales.xls'));
      const d = await read('legacy/sales.xls');
      expect(d.kind).toBe('xlsx');
      expect(d.text).toContain('| 门店 | 营收 | 日期 | 富文本单元格 |');
      expect(d.text).toContain('| 城东店 | 128.5 | 2026-12-01 12:00:00 | 257 |');
      expect(d.text).toContain('| 内联文字 | TRUE | #DIV/0! | 42 |');
      expect(d.text).toContain('合并单元格 1 处：A5:B5');
      expect(d.text).toContain('# Sheet：隐藏表（隐藏）');
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  }, 150_000);
});

describe('file_read — 老版 Office（.doc / .xls / .ppt）', () => {
  const soffice = locateOfficeConverter();

  it('只有文件头、结构不合规的假老格式：认出是老格式，如实说明文件无效，不去转换（办公软件会把它当纯文本转出一堆乱字）', async () => {
    const d = await read('docs/legacy.doc');
    expect(d.kind).toBe('ole');
    expect(d.meta.legacy).toBe('.doc');
    expect(d.text).toContain('不是有效的老版 Office 文件'); // 前提：样本只是 8 字节签名加空数据
    expect(d.text).not.toContain('ÐÏ');
  });

  it('文件头合规、但关掉了转换（CORAL_SOFFICE_PATH=off）：如实说没找到办公软件，并给两条路', async () => {
    const before = process.env.CORAL_SOFFICE_PATH;
    process.env.CORAL_SOFFICE_PATH = 'off';
    try {
      const d = await read('docs/legacy-valid.doc');
      expect(d.kind).toBe('ole');
      expect(d.meta.legacy).toBe('.doc');
      expect(d.text).toContain('本机没找到能转换它的办公软件');
      expect(d.text).toContain('另存为 .docx');
    } finally {
      if (before === undefined) delete process.env.CORAL_SOFFICE_PATH; else process.env.CORAL_SOFFICE_PATH = before;
    }
  });

  it.skipIf(!soffice)('文件头合规、后面没有内容的假老格式：办公软件也会"转"出空文档或乱码，要如实说读不出，不能当成读到了', async () => {
    const d = await read('docs/legacy-valid.doc');
    expect(d.kind).toBe('ole'); // 前提：没被当成读成功
    expect(d.text).toMatch(/读出任何内容|转成了一堆乱码/);
  }, 90_000);

  it.skipIf(!soffice)('自带解析不认的更老结构（版本号很小的 .doc）：有办公软件就转成新格式再读，说明里写明是转换来的', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coral-legacy-old-'));
    try {
      const profile = join(dir, 'profile');
      mkdirSync(profile);
      const r = spawnSync(soffice!, ['--headless', '--norestore', '-env:UserInstallation=' + pathToFileURL(profile).href, '--convert-to', 'doc', '--outdir', dir, join(ws, 'docs', 'report.docx')], { encoding: 'utf-8' });
      expect(r.status, r.stderr).toBe(0);
      expect(existsSync(join(dir, 'report.doc'))).toBe(true); // 前提：真的造出了一个老版 .doc
      // 把文件头里的版本号（nFib）改小，模拟自带解析不认的结构：办公软件不看这个字段，照样能转
      mkdirSync(join(ws, 'legacy'), { recursive: true });
      const bytes = readFileSync(join(dir, 'report.doc'));
      const wdAt = bytes.indexOf(Buffer.from([0xec, 0xa5, 0x01, 0x01])) >= 0 ? bytes.indexOf(Buffer.from([0xec, 0xa5, 0x01, 0x01])) : bytes.indexOf(Buffer.from([0xec, 0xa5, 0xc1, 0x00])); // WordDocument 流的开头：签名 0xA5EC、后面是 nFib
      expect(wdAt).toBeGreaterThan(0);
      bytes[wdAt + 2] = 0x65;
      bytes[wdAt + 3] = 0x00;
      writeFileSync(join(ws, 'legacy', 'old6.doc'), bytes);
      const d = await read('legacy/old6.doc');
      expect(d.kind).toBe('docx'); // 前提：办公软件把它转成了新格式
      expect(d.meta).toMatchObject({ legacy: '.doc', convertedTo: 'docx' });
      expect(d.notes[0]).toContain('已用办公软件转成 .docx 后读取');
      expect(d.text).toContain('2026 年第四季度经营简报');
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  }, 150_000);

  it('老版 .doc（手写的最小 Word 97 文件）：自带的标准库解析——正文、表格、脚注和页眉页脚都读出来，不靠办公软件，说明里写清是简化读取', async () => {
    const before = process.env.CORAL_SOFFICE_PATH;
    process.env.CORAL_SOFFICE_PATH = 'off'; // 前提：就算没有办公软件也要读出来
    try {
      const d = await read('docs/legacy-min.doc');
      expect(d.kind).toBe('docx');
      expect(d.meta).toMatchObject({ legacy: '.doc', simpleParse: true, tables: 1 });
      expect(d.text).toContain('老版 Word 简报');
      expect(d.text).toContain('第一段正文。');
      expect(d.text).toContain('| 甲 | 乙 |');
      expect(d.text).toContain('| 丙 | 丁 |');
      expect(d.text).toContain('结尾段落');
      expect(d.text).toContain('脚注一');
      expect(d.text).toContain('页眉文字');
      expect(d.notes[0]).toContain('简化方式');
    } finally {
      if (before === undefined) delete process.env.CORAL_SOFFICE_PATH; else process.env.CORAL_SOFFICE_PATH = before;
    }
  });

  it('老版 .ppt（手写的最小 PowerPoint 文件）：每页的标题、文字块按顺序读出，备注跟在对应页后面', async () => {
    const d = await read('docs/legacy-min.ppt');
    expect(d.kind).toBe('pptx');
    expect(d.meta).toMatchObject({ legacy: '.ppt', slides: 2, simpleParse: true });
    expect(d.text).toContain('## 第 1 页：第一页标题');
    expect(d.text).toContain('- 要点一');
    expect(d.text).toContain('- ASCII line');
    expect(d.text).toContain('备注：这是备注');
    expect(d.text).toContain('## 第 2 页：第二页标题');
    expect(d.notes[0]).toContain('简化方式');
  });

  it('老版 .doc 标了"已加密"：如实说读不了，不去猜内容', async () => {
    const d = await read('docs/legacy-min-encrypted.doc');
    expect(d.kind).toBe('ole');
    expect(d.text).toContain('密码');
    expect(d.text).not.toContain('老版 Word 简报');
  });

  it('自带解析读不出内容、又关掉了办公软件：两头都如实说', async () => {
    const before = process.env.CORAL_SOFFICE_PATH;
    process.env.CORAL_SOFFICE_PATH = 'off';
    try {
      const d = await read('docs/legacy-valid.doc');
      expect(d.text).toContain('自带的简化解析没读出内容');
      expect(d.text).toContain('本机没找到能转换它的办公软件');
    } finally {
      if (before === undefined) delete process.env.CORAL_SOFFICE_PATH; else process.env.CORAL_SOFFICE_PATH = before;
    }
  });

  it.skipIf(!soffice)('真的老版 .doc / .ppt（办公软件从新格式转出来的）：.doc 的表格行列对（段落属性里认行尾），.ppt 每页的文字都在', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'coral-legacy-real-'));
    try {
      const profile = join(dir, 'profile');
      mkdirSync(profile);
      const r = spawnSync(soffice!, ['--headless', '--norestore', '-env:UserInstallation=' + pathToFileURL(profile).href, '--convert-to', 'doc', '--outdir', dir, join(ws, 'docs', 'report.docx')], { encoding: 'utf-8' });
      expect(r.status, r.stderr).toBe(0);
      const r2 = spawnSync(soffice!, ['--headless', '--norestore', '-env:UserInstallation=' + pathToFileURL(profile).href, '--convert-to', 'ppt', '--outdir', dir, join(ws, 'docs', 'slides.pptx')], { encoding: 'utf-8' });
      expect(r2.status, r2.stderr).toBe(0);
      mkdirSync(join(ws, 'legacy'), { recursive: true });
      copyFileSync(join(dir, 'report.doc'), join(ws, 'legacy', 'real.doc'));
      copyFileSync(join(dir, 'slides.ppt'), join(ws, 'legacy', 'real.ppt'));
      const doc = await read('legacy/real.doc');
      expect(doc.kind).toBe('docx'); // 前提：自带解析读出来了（没退到办公软件）
      expect(doc.meta.simpleParse).toBe(true);
      expect(doc.text).toContain('| 地区 | 营收（万元） | 同比 |');
      expect(doc.text).toContain('| 华东 | 520 | +12% |');
      expect(doc.text).toContain('| 华南 |  | 待核 |'); // 中间的空单元格：只按文字猜会把它当成行尾，把一行拆成两行
      expect(doc.text).not.toContain('| 表格： |'); // 表格前的说明段落不会被并进表格
      expect(doc.text).toContain('数据口径见附注'); // 脚注
      const ppt = await read('legacy/real.ppt');
      expect(ppt.kind).toBe('pptx');
      expect(ppt.meta.slides).toBe(2);
      expect(ppt.text).toContain('第 1 页：第三季度回顾');
      expect(ppt.text).toContain('- 营收创新高');
      expect(ppt.text).toContain('第 2 页：下一步');
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  }, 150_000);

  it('locateOfficeConverter：显式路径优先（得真的存在），否则沿 PATH 和常见位置找，都没有就返回 null', () => {
    const dir = mkdtempSync(join(tmpdir(), 'coral-soffice-'));
    try {
      mkdirSync(join(dir, 'lo', 'program'), { recursive: true });
      const exe = join(dir, 'lo', 'program', 'soffice.exe');
      writeFileSync(exe, '');
      const env = { PATH: join(dir, 'nope') };
      expect(locateOfficeConverter(() => false, { ...env, CORAL_SOFFICE_PATH: exe }, 'linux')).toBeNull(); // 说不存在就不认
      expect(locateOfficeConverter(p => p === exe, { ...env, CORAL_SOFFICE_PATH: exe }, 'linux')).toBe(exe);
      expect(locateOfficeConverter(() => true, { ...env, CORAL_SOFFICE_PATH: 'off' }, 'linux')).toBeNull(); // off = 关掉这条转换
      expect(locateOfficeConverter(p => p === exe, { PATH: join(dir, 'lo', 'program') }, 'win32')).toBe(exe);
      expect(locateOfficeConverter(p => p === '/Applications/LibreOffice.app/Contents/MacOS/soffice', { PATH: '' }, 'darwin')).toBe('/Applications/LibreOffice.app/Contents/MacOS/soffice');
      expect(locateOfficeConverter(() => false, { PATH: '' }, 'linux')).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('file_read — Word、参数与错误', () => {
  it('Word：标题层级、多级列表、表格、批注脚注页眉页脚都在结果里', async () => {
    const d = await read('docs/report.docx');
    expect(d.kind).toBe('docx');
    expect(d.text).toContain('# 2026 年第四季度经营简报');
    expect(d.text).toContain('## *重点地区*');
    expect(d.text).toContain('### 展望');
    expect(d.text).toContain('### 自定义小节');
    expect(d.text).toContain('本季度营收 **增长 12%**，详见 数据来源 (https://example.com/source)。');
    expect(d.text).toContain('1. 巩固存量');
    expect(d.text).toContain('  a) 续约');
    expect(d.text).toContain('三、第三项起数'); // 编号实例的"从 3 开始数"要生效
    expect(d.text).toContain('| 地区 | 营收（万元） | 同比 |');
    expect(d.text).toContain('| 合计 |  | 980 |');
    expect(d.text).toContain('[批注0] “需要核对的数字” 李四：这个数字请再核对一次');
    expect(d.text).toContain('[^1] 数据口径见附注');
    expect(d.text).toContain('页眉：内部资料');
    expect(d.meta.title).toBe('2026 年第四季度经营简报');
    expect(d.meta.revisions).toEqual({ ins: 1, del: 1 });
    expect(d.meta.images[0]).toMatchObject({ name: 'image1.png', width: 4, height: 4 });
  });

  it('权限位 auto、可并发（只读工具，只读工作区也能用）', () => {
    expect(fileReadTool.permission).toBe('auto');
    expect(fileReadTool.isConcurrencySafe).toBe(true);
    expect(fileReadTool.effects).toEqual({ idempotent: true });
  });

  it('行列参数：没给或不是数就用默认，越界夹回合法范围', () => {
    expect(intOption(undefined, 200, 20000)).toBe(200);
    expect(intOption('abc', 64, 1024)).toBe(64);
    expect(intOption('5', 200, 20000)).toBe(5);
    expect(intOption(3.9, 200, 20000)).toBe(3);
    expect(intOption(999999, 200, 20000)).toBe(20000);
    expect(intOption(-4, 200, 20000)).toBe(1);
  });

  it('默认上限跟环境变量走（FILE_READ_MAX_ROWS / FILE_READ_MAX_COLS），并夹在合法范围里', async () => {
    process.env.FILE_READ_MAX_ROWS = '7';
    process.env.FILE_READ_MAX_COLS = '999999';
    vi.resetModules();
    try {
      const { platformConfig } = await import('../../services/config.js');
      expect(platformConfig.fileReadMaxRows).toBe(7);
      expect(platformConfig.fileReadMaxCols).toBe(1024);
    } finally {
      delete process.env.FILE_READ_MAX_ROWS;
      delete process.env.FILE_READ_MAX_COLS;
      vi.resetModules();
    }
  });

  it('越界 → PATH_ESCAPE；不存在 → FILE_NOT_FOUND；超过 50MB → FILE_TOO_LARGE', async () => {
    const escape = await fileReadTool.invoke({ path: '../../etc/passwd' }, ctx());
    expect(escape.error?.code).toBe('PATH_ESCAPE');
    const missing = await fileReadTool.invoke({ path: 'docs/nope.xlsx' }, ctx());
    expect(missing.error?.code).toBe('FILE_NOT_FOUND');
    const virtual = await fileReadTool.invoke({ path: 'docs/nope.zip/docs/sales.xlsx' }, ctx());
    expect(virtual.error?.code).toBe('FILE_NOT_FOUND'); // 前提：那个包不存在，不能把"包/成员"当成真路径放过去
    const huge = join(ws, 'docs', 'huge.bin');
    closeSync(openSync(huge, 'w'));
    truncateSync(huge, 51 * 1024 * 1024); // 稀疏文件：只占位不占盘
    const big = await fileReadTool.invoke({ path: 'docs/huge.bin' }, ctx());
    expect(big.error?.code).toBe('FILE_TOO_LARGE');
  });
});
