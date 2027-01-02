import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { spawnSync } from 'child_process';
import { tmpdir } from 'os';
import { join } from 'path';
import { pdfWriteTool } from '../builtin/pdf.js';
import { fileReadTool } from '../builtin/file-read.js';
import { detectPython, locateOfficeConverter } from '../builtin/office-helper.js';
import { makeToolContext } from '../types.js';

/**
 * pdf_write：Markdown → PDF，三条路——办公软件（先生成 Word 再转）/ PyMuPDF / 标准库自己排。
 * 标准库那条任何机器都能走，所以在 CI 上也跑；另外两条按本机有没有相应软件决定跑不跑。
 * 读回用随仓库带的 pypdf（经 file_read），核对页数和中文文字。
 */
const tmp = mkdtempSync(join(tmpdir(), 'coral-pdf-write-'));
const ws = join(tmp, 'ws');
beforeAll(() => mkdirSync(ws, { recursive: true }));
afterAll(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }));
const ctx = () => makeToolContext({ workspaceDir: ws });
const soffice = locateOfficeConverter();
const python = detectPython();
const hasFitz = !!python && spawnSync(python, ['-c', 'import fitz'], { stdio: 'ignore' }).status === 0;

const MD = [
  '# 2026 年第四季度经营简报', '', '本季度营收 **512 万元**，同比增长 12%。', '',
  '## 一、数据', '', '| 区域 | 营收（万元） | 同比 |', '|---|---|---|', '| 华东 | 512 | +12% |', '| 华南 | 438.5 | +9% |', '',
  '- 华东：增长最快', '- 华南：持平', '', '> 保持增长势头', '', '```py', 'print("hello")', '```',
].join('\n');
const LONG = MD + '\n\n' + Array.from({ length: 60 }, (_, i) => `## 第 ${i + 1} 节\n\n${'这是正文。'.repeat(20)}`).join('\n\n');
const readBack = async (path: string) => ((await fileReadTool.invoke({ path }, ctx())).data as any);

describe('pdf_write — engine=builtin（标准库自己排，任何机器都能出）', () => {
  it('中文标题、表格、要点都在；用随仓库带的 pypdf 读回页数和文字；页脚有页码', async () => {
    const w = await pdfWriteTool.invoke({ path: 'builtin.pdf', content: MD, engine: 'builtin' }, ctx());
    expect(w.ok, JSON.stringify(w.error)).toBe(true);
    const d = w.data as any;
    expect(d.engine).toBe('builtin');
    expect(d.pages).toBeGreaterThanOrEqual(1);
    expect(d.textChars).toBeGreaterThan(80); // 前提：pypdf 从文件里读出了文字（不是空壳）
    expect(readFileSync(join(ws, 'builtin.pdf')).subarray(0, 5).toString('latin1')).toBe('%PDF-');
    const back = await readBack('builtin.pdf');
    expect(back.kind).toBe('pdf');
    expect(back.text).toContain('2026 年第四季度经营简报');
    expect(back.text).toContain('512 万元');
    expect(back.text).toContain('华南');
    expect(back.text).toContain('+9%'); // 只在表格里出现过
    expect(back.text).toContain('保持增长势头');
  }, 20000);

  it('内容多了会分页：页数对得上，第二页的页脚写着它的页号和总页数', async () => {
    const w = await pdfWriteTool.invoke({ path: 'long.pdf', content: LONG, engine: 'builtin' }, ctx());
    expect(w.ok, JSON.stringify(w.error)).toBe(true);
    expect((w.data as any).pages).toBeGreaterThanOrEqual(3);
    const back = await readBack('long.pdf');
    expect(back.meta.pages).toBe((w.data as any).pages);
    expect(back.text).toContain(`2 / ${(w.data as any).pages}`);
  }, 20000);
});

describe('pdf_write — engine=auto（按本机条件挑路）', () => {
  it('结果里写明用的是哪条路；没走通的路也列出来', async () => {
    const before = process.env.CORAL_SOFFICE_PATH;
    if (soffice) process.env.CORAL_SOFFICE_PATH = soffice;
    try {
    const w = await pdfWriteTool.invoke({ path: 'auto.pdf', content: MD }, ctx());
    if (soffice) expect((w.data as any).engine).toBe('office'); // 本机有办公软件：auto 先用它（版式最全）
    expect(w.ok, JSON.stringify(w.error)).toBe(true);
    const d = w.data as any;
    expect(['office', 'pymupdf', 'builtin']).toContain(d.engine);
    expect(d.engineLabel).not.toBe('');
    expect(d.fallbacks).toEqual(expect.any(Array));
    expect((back = await readBack('auto.pdf')).text).toContain('2026 年第四季度经营简报');
    } finally {
      if (before === undefined) delete process.env.CORAL_SOFFICE_PATH; else process.env.CORAL_SOFFICE_PATH = before;
    }
  }, 150_000);
  let back: any;
});

describe('pdf_write — 另外两条路（本机有相应软件才跑）', () => {
  it.skipIf(!hasFitz)('engine=pymupdf：快，中文字体内嵌；读回有真正的项目符号', async () => {
    const w = await pdfWriteTool.invoke({ path: 'fitz.pdf', content: MD, engine: 'pymupdf' }, ctx());
    expect(w.ok, JSON.stringify(w.error)).toBe(true);
    expect((w.data as any).engine).toBe('pymupdf');
    const back = await readBack('fitz.pdf');
    expect(back.text).toContain('2026 年第四季度经营简报');
    expect(back.text).toContain('•');
  }, 20000);

  it.skipIf(!soffice)('engine=office：先生成 Word 再转，版式最全；页数和读回的文字都在', async () => {
    const before = process.env.CORAL_SOFFICE_PATH;
    process.env.CORAL_SOFFICE_PATH = soffice;
    try {
      const w = await pdfWriteTool.invoke({ path: 'office.pdf', content: MD, engine: 'office' }, ctx());
      expect(w.ok, JSON.stringify(w.error)).toBe(true);
      expect((w.data as any).engine).toBe('office');
      expect((w.data as any).pages).toBeGreaterThanOrEqual(1);
      const back = await readBack('office.pdf');
      expect(back.text).toContain('2026 年第四季度经营简报');
      expect(back.text).toContain('+12%');
    } finally {
      if (before === undefined) delete process.env.CORAL_SOFFICE_PATH; else process.env.CORAL_SOFFICE_PATH = before;
    }
  }, 150_000);

  it('engine=office 但本机关掉了办公软件：如实报错，不悄悄换一条路', async () => {
    const before = process.env.CORAL_SOFFICE_PATH;
    process.env.CORAL_SOFFICE_PATH = 'off';
    try {
      const w = await pdfWriteTool.invoke({ path: 'nope.pdf', content: MD, engine: 'office' }, ctx());
      expect(w.ok).toBe(false);
      expect(w.error?.message).toContain('办公软件');
      expect(w.error?.code).toBe('OFFICE_ERROR');
    } finally {
      if (before === undefined) delete process.env.CORAL_SOFFICE_PATH; else process.env.CORAL_SOFFICE_PATH = before;
    }
  }, 20000);
});

describe('pdf_write — 参数', () => {
  it('engine 不认识 / 非 .pdf 路径 / 空 content → BAD_INPUT；权限位 approval、效果声明 writesFilesystem', async () => {
    const bad = await pdfWriteTool.invoke({ path: 'a.pdf', content: 'x', engine: 'latex' }, ctx());
    expect(bad.error?.code).toBe('BAD_INPUT');
    expect(bad.error?.message).toContain('auto / office / pymupdf / builtin');
    expect((await pdfWriteTool.invoke({ path: 'a.docx', content: 'x' }, ctx())).error?.code).toBe('BAD_INPUT');
    expect((await pdfWriteTool.invoke({ path: 'a.pdf', content: '' }, ctx())).error?.code).toBe('BAD_INPUT');
    expect(pdfWriteTool.permission).toBe('approval');
    expect(pdfWriteTool.effects).toMatchObject({ writesFilesystem: true });
  });
});
