import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { spawnSync } from 'child_process';
import { tmpdir } from 'os';
import { join } from 'path';
import { pathToFileURL } from 'url';
import { pptxWriteTool } from '../builtin/pptx.js';
import { fileReadTool } from '../builtin/file-read.js';
import { detectPython, locateOfficeConverter } from '../builtin/office-helper.js';
import { makeToolContext } from '../types.js';
import { readZipEntries } from './zip-peek.js';

/**
 * pptx_write（纯标准库 OOXML）：Markdown 大纲 → 封面 + 每个标题一页；要点带层级、表格、图片。
 * 生成后用自己的读取器读回核对；办公软件在的话再让它转一次 PDF，证明 PowerPoint 类软件打得开、页数一致。
 */
const tmp = mkdtempSync(join(tmpdir(), 'coral-pptx-write-'));
const ws = join(tmp, 'ws');
beforeAll(() => { mkdirSync(ws, { recursive: true }); });
afterAll(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }));
const ctx = () => makeToolContext({ workspaceDir: ws });
const soffice = locateOfficeConverter();
const python = detectPython();

const MD = [
  '# 2026 年第四季度经营简报', '', '汇报人：运营部', '',
  '## 一、总体情况', '', '本季度营收 **512 万元**，同比增长 12%。', '', '- 华东：增长最快', '  - 重点客户续约', '- 华南：持平', '',
  '1. 第一步', '2. 第二步', '',
  '## 二、数据', '', '| 区域 | 营收（万元） | 同比 |', '|---|---|---|', '| 华东 | 512 | +12% |', '| 华南 | 438.5 | +9% |', '',
  '## 三、配图', '', '![示意图](tiny.png)', '![没有的](nope.png)',
].join('\n');

describe('pptx_write — Markdown 大纲写成真 PowerPoint', () => {
  beforeAll(() => {
    writeFileSync(join(ws, 'tiny.png'), Buffer.from('89504e470d0a1a0a0000000d4948445200000004000000040806000000a6f1b9cf0000000a49444154789c6360000000020001', 'hex'));
  });

  it('封面 + 每个标题一页；标题、要点（含层级）、表格、图片都在，自己的读取器读回一致', async () => {
    const w = await pptxWriteTool.invoke({ path: 'out/简报.pptx', content: MD }, ctx());
    expect(w.ok, JSON.stringify(w.error)).toBe(true);
    expect(w.data).toMatchObject({ slides: 4, tables: 1, images: 1, title: '2026 年第四季度经营简报' });
    expect((w.data as any).bullets).toBeGreaterThan(5);
    expect(existsSync(join(ws, 'out', '简报.pptx'))).toBe(true);
    expect(readFileSync(join(ws, 'out', '简报.pptx')).subarray(0, 2).toString('latin1')).toBe('PK'); // 真的 zip

    const entries = readZipEntries(readFileSync(join(ws, 'out', '简报.pptx')));
    for (const part of ['[Content_Types].xml', '_rels/.rels', 'ppt/presentation.xml', 'ppt/slideMasters/slideMaster1.xml', 'ppt/slideLayouts/slideLayout1.xml', 'ppt/theme/theme1.xml', 'ppt/slides/slide1.xml', 'ppt/slides/slide4.xml']) {
      expect(entries[part], part).toBeDefined(); // 前提：PowerPoint 打开要用的部件都在
    }
    const slide2 = entries['ppt/slides/slide2.xml'].toString('utf-8');
    expect(slide2).toContain('<p:ph type="title"/>');
    expect(slide2).toContain('<a:bodyPr>'); // 文字体元素名是 a:bodyPr（写成 a:body 办公软件会把形状整个丢掉）
    expect(slide2).toContain('<a:buChar char="•"/>');
    expect(slide2).toContain('lvl="1"');
    expect(slide2).toContain('<a:t>512 万元</a:t>');
    expect(slide2).not.toContain('**');
    expect(entries['ppt/slides/slide1.xml'].toString('utf-8')).toContain('algn="ctr"'); // 封面标题居中
    expect(entries['ppt/_rels/presentation.xml.rels'].toString('utf-8')).toContain('slides/slide4.xml'); // 最后一页也登记在文稿里
    expect(entries['ppt/slides/slide3.xml'].toString('utf-8')).toContain('<a:tbl>');
    expect(entries['ppt/slides/_rels/slide4.xml.rels'].toString('utf-8')).toContain('media/');
    expect(Object.keys(entries).some(k => k.startsWith('ppt/media/'))).toBe(true);

    const back = await fileReadTool.invoke({ path: 'out/简报.pptx' }, ctx());
    expect(back.ok, JSON.stringify(back.error)).toBe(true);
    const d = back.data as any;
    expect(d.kind).toBe('pptx');
    expect(d.meta.slides).toBe(4);
    expect(d.text).toContain('## 第 1 页：2026 年第四季度经营简报');
    expect(d.text).toContain('## 第 2 页：一、总体情况');
    expect(d.text).toContain('| 华东 | 512 | +12% |');
    expect(d.text).toContain('[图片缺失：nope.png]'); // 没有的图片留一行说明，不报错也不悄悄吞掉
  }, 20000);

  it('没有标题的 Markdown 也能出：一页没标题的稿子；引用和代码块各成要点', async () => {
    const w = await pptxWriteTool.invoke({ path: 'plain.pptx', content: '一句话。\n\n> 引用\n\n```py\nprint(1)\n```' }, ctx());
    expect(w.ok, JSON.stringify(w.error)).toBe(true);
    expect((w.data as any).slides).toBe(1);
    const slide = readZipEntries(readFileSync(join(ws, 'plain.pptx')))['ppt/slides/slide1.xml'].toString('utf-8');
    expect(slide).toContain('一句话。');
    expect(slide).toContain(' i="1"');
    expect(slide).toContain('Consolas');
  }, 20000);

  it('非 .pptx 路径 / 空 content / 超 10MB → BAD_INPUT；越界 → PATH_ESCAPE', async () => {
    expect((await pptxWriteTool.invoke({ path: 'a.docx', content: 'x' }, ctx())).error?.code).toBe('BAD_INPUT');
    expect((await pptxWriteTool.invoke({ path: 'a.pptx', content: '' }, ctx())).error?.code).toBe('BAD_INPUT');
    expect((await pptxWriteTool.invoke({ path: 'a.pptx', content: 'x'.repeat(10 * 1024 * 1024 + 1) }, ctx())).error?.code).toBe('BAD_INPUT');
    expect((await pptxWriteTool.invoke({ path: '../a.pptx', content: 'x' }, ctx())).error?.code).toBe('PATH_ESCAPE');
  });

  it('权限位 approval、效果声明 writesFilesystem（和其它写工具一致）', () => {
    expect(pptxWriteTool.permission).toBe('approval');
    expect(pptxWriteTool.effects).toMatchObject({ writesFilesystem: true });
  });

  it.skipIf(!soffice || !python)('办公软件打得开：转成 PDF 后页数和幻灯片数一致，每页都有标题', async () => {
    const w = await pptxWriteTool.invoke({ path: 'open.pptx', content: MD }, ctx());
    expect(w.ok).toBe(true);
    const dir = mkdtempSync(join(tmpdir(), 'coral-pptx-open-'));
    try {
      const profile = join(dir, 'profile');
      mkdirSync(profile);
      const r = spawnSync(soffice!, ['--headless', '--norestore', '-env:UserInstallation=' + pathToFileURL(profile).href, '--convert-to', 'pdf', '--outdir', dir, join(ws, 'open.pptx')], { encoding: 'utf-8' });
      expect(r.status, r.stderr).toBe(0);
      expect(existsSync(join(dir, 'open.pdf'))).toBe(true); // 前提：办公软件真的转出了文件
      const helper = join(process.cwd(), '..', '..', 'skills', '_lib', 'office_text.py');
      const res = spawnSync(python!, [helper], { input: JSON.stringify({ mode: 'read', path: join(dir, 'open.pdf'), options: {} }), encoding: 'utf-8', env: { ...process.env, PYTHONUTF8: '1', CORAL_PDF_BACKEND: 'pypdf' } });
      const d = JSON.parse(res.stdout.trim());
      expect(d.meta.pages).toBe((w.data as any).slides);
      expect(d.markdown).toContain('2026 年第四季度经营简报'); // 标题文字真的渲染出来了
      expect(d.markdown).toContain('重点客户续约');
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    }
  }, 150_000);
});
