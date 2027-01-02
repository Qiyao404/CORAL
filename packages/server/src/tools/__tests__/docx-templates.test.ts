import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { docxReadTool, docxWriteTool } from '../builtin/docx.js';
import { detectPython } from '../builtin/office-helper.js';
import { makeToolContext } from '../types.js';
import { readZipEntries } from './zip-peek.js';

/**
 * docx_write 的模板与样式覆盖：同一份 Markdown 可以按"默认 / 报告 / 公文"三种版式出，也能用 styles 逐项覆盖。
 * 公文版式对齐仓库里公文生成脚本用的那一套数值（页边距、标题、正文、行距、页码）。
 */
const tmp = mkdtempSync(join(tmpdir(), 'coral-docx-templates-'));
const ws = join(tmp, 'ws');
const ctx = () => makeToolContext({ workspaceDir: ws });
beforeAll(() => mkdirSync(ws, { recursive: true }));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const TITLE = '关于开展年度安全检查的通知';
const MD = [
  `# ${TITLE}`,
  '',
  '各部门、各分公司：',
  '',
  '为进一步加强安全生产管理，现将有关事项通知如下。',
  '',
  '## 一、检查范围',
  '',
  '各部门所属办公场所、仓库及外派机构。',
  '',
  '| 项目 | 负责人 |',
  '|---|---|',
  '| 消防 | 张三 |',
  '',
  '### （一）时间安排',
  '',
  '自查阶段从本月开始。',
].join('\n');

const write = (name: string, extra: Record<string, unknown> = {}) =>
  docxWriteTool.invoke({ path: name, content: MD, ...extra }, ctx());
const parts = (name: string) => {
  const e = readZipEntries(readFileSync(join(ws, name)));
  const s = (k: string) => (e[k] ? e[k].toString('utf-8') : '');
  return {
    names: Object.keys(e), doc: s('word/document.xml'), styles: s('word/styles.xml'), settings: s('word/settings.xml'),
    footer: s('word/footer1.xml'), footer2: s('word/footer2.xml'), header: s('word/header1.xml'),
  };
};
const heading = (stylesXml: string, lvl: number) =>
  stylesXml.slice(stylesXml.indexOf(`w:styleId="Heading${lvl}"`), stylesXml.indexOf(`w:styleId="Heading${lvl + 1}"`));

describe('docx_write — 模板', () => {
  it('不指定模板：沿用原来的版式（无首行缩进、四边 2.54 厘米、页脚"第 X 页 / 共 Y 页"），结果里写明用的是默认模板', async () => {
    const w = await write('a-default.docx');
    expect(w.ok, JSON.stringify(w.error)).toBe(true);
    expect((w.data as any).template).toBe('default');
    const p = parts('a-default.docx');
    expect(p.styles).not.toContain('w:firstLineChars');
    expect(p.doc).toContain('<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"');
    expect(p.footer).toContain(' 页 / 共 ');
    expect(p.footer).toContain('PAGE');
    expect(p.names).not.toContain('word/header1.xml');
    expect(p.names).not.toContain('word/footer2.xml');
    expect(heading(p.styles, 1)).toContain('<w:b/>'); // 默认标题加粗
    expect(heading(p.styles, 2)).not.toContain('w:firstLineChars="200"'); // 默认模板的标题不缩进
  });

  it('公文模板：页边距 37/35/28/26 毫米、正文仿宋三号、固定 28 磅行距、首行缩进两字、标题小标宋二号居中不加粗、页码"— X —"单双页分左右', async () => {
    const w = await write('b-official.docx', { template: 'official' });
    expect(w.ok, JSON.stringify(w.error)).toBe(true);
    expect((w.data as any).template).toBe('official');
    const p = parts('b-official.docx');
    expect(p.doc).toContain('<w:pgMar w:top="2098" w:right="1474" w:bottom="1984" w:left="1587"');
    expect(p.styles).toContain('<w:rFonts w:ascii="Times New Roman" w:hAnsi="Times New Roman" w:eastAsia="仿宋_GB2312" w:cs="Times New Roman"/>');
    expect(p.styles).toMatch(/<w:sz w:val="32"\/><w:szCs w:val="32"\/>/); // 三号 = 16 磅
    expect(p.styles).toContain('<w:pPrDefault><w:pPr><w:spacing w:after="0" w:line="560" w:lineRule="exact"/><w:ind w:firstLineChars="200"/></w:pPr></w:pPrDefault>');
    const h1 = heading(p.styles, 1);
    expect(h1).toContain('w:eastAsia="方正小标宋简体"');
    expect(h1).toContain('<w:sz w:val="44"/>'); // 二号 = 22 磅
    expect(h1).toContain('<w:jc w:val="center"/>');
    expect(h1).not.toContain('<w:b/>');
    expect(heading(p.styles, 2)).toContain('w:eastAsia="黑体"');
    expect(heading(p.styles, 3)).toContain('w:eastAsia="楷体_GB2312"');
    expect(heading(p.styles, 4)).toContain('<w:b/>'); // 四级起仿宋加粗
    // 公文的一级小标题（一、）、二级（（一））像正文一样首行缩进两字；默认模板的标题不缩进
    expect(heading(p.styles, 2)).toContain('<w:ind w:firstLineChars="200"/>');
    expect(heading(p.styles, 3)).toContain('<w:ind w:firstLineChars="200"/>');
    // 页码：单页靠右、双页靠左的"— X —"，并打开奇偶页不同
    expect(p.footer).toContain('—');
    expect(p.footer).toContain('<w:jc w:val="right"/>');
    expect(p.footer2).toContain('<w:jc w:val="left"/>');
    expect(p.settings).toContain('<w:evenAndOddHeaders/>');
    expect(p.doc).toContain('<w:footerReference w:type="even"');
    // 主送机关顶格，其余正文段落缩进两字；表格单元格不缩进
    expect(p.doc).toContain('<w:p><w:pPr><w:ind w:firstLineChars="0" w:firstLine="0"/></w:pPr><w:r><w:t xml:space="preserve">各部门、各分公司：</w:t></w:r></w:p>');
    expect(p.doc).not.toContain('<w:ind w:firstLineChars="0" w:firstLine="0"/></w:pPr><w:r><w:t xml:space="preserve">为进一步加强');
    expect(p.doc.slice(p.doc.indexOf('<w:tbl>'))).toContain('<w:ind w:firstLineChars="0" w:firstLine="0"/>');
    // 内容本身照常读得回来
    const r = await docxReadTool.invoke({ path: 'b-official.docx' }, ctx());
    expect((r.data as any).text).toContain('各部门、各分公司：');
    expect((r.data as any).meta.tables).toBe(1);
  });

  it('报告模板：标题居中、正文首行缩进两字、页眉写文档标题', async () => {
    const w = await write('c-report.docx', { template: 'report' });
    expect(w.ok, JSON.stringify(w.error)).toBe(true);
    const p = parts('c-report.docx');
    expect(heading(p.styles, 1)).toContain('<w:jc w:val="center"/>');
    expect(heading(p.styles, 1)).toContain('<w:sz w:val="44"/>');
    expect(p.styles).toContain('w:firstLineChars="200"');
    expect(p.header).toContain(TITLE);
    expect(p.doc).toContain('<w:headerReference w:type="default"');
    expect(p.doc).not.toContain('w:footerReference w:type="even"'); // 页码还是"第 X 页 / 共 Y 页"，不分单双页
  });

  it('styles 覆盖：正文字体字号、固定行距、页边距、页码关掉、页眉文字，都盖在默认模板之上；结果里带回实际生效的样式', async () => {
    const w = await write('d-override.docx', { styles: { font: '楷体', size: 14, lineSpacing: '28pt', margins: { top: 3, left: 2 }, pageNumbers: false, header: '内部资料', firstLineIndent: 0 } });
    expect(w.ok, JSON.stringify(w.error)).toBe(true);
    expect((w.data as any).template).toBe('default');
    expect((w.data as any).style).toMatchObject({ font: '楷体', size: 14, lineSpacing: '28pt', pageNumbers: false, header: '内部资料' });
    expect((w.data as any).style.marginsCm).toEqual({ top: 3, right: 2.5, bottom: 2.5, left: 2 });
    const p = parts('d-override.docx');
    expect(p.styles).toContain('w:eastAsia="楷体"');
    expect(p.styles).toMatch(/<w:sz w:val="28"\/><w:szCs w:val="28"\/>/);
    expect(p.styles).toContain('<w:spacing w:after="120" w:line="560" w:lineRule="exact"/>');
    expect(p.doc).toContain('<w:pgMar w:top="1701" w:right="1440" w:bottom="1440" w:left="1134"');
    expect(p.footer).toBe(''); // 页码关掉：没有页脚部件
    expect(p.doc).not.toContain('w:footerReference');
    expect(p.header).toContain('内部资料');
    expect(p.styles).not.toContain('w:firstLineChars');
  });

  it('覆盖只动点名的那几项：公文模板改正文字体为不带后缀的仿宋，页边距、行距、标题都不变', async () => {
    const w = await write('e-official-font.docx', { template: 'official', styles: { font: '仿宋' } });
    expect(w.ok, JSON.stringify(w.error)).toBe(true);
    const p = parts('e-official-font.docx');
    expect(p.styles).toContain('w:eastAsia="仿宋" w:cs=');
    expect(p.doc).toContain('<w:pgMar w:top="2098"');
    expect(p.styles).toContain('w:line="560" w:lineRule="exact"');
    expect(heading(p.styles, 1)).toContain('w:eastAsia="方正小标宋简体"');
  });

  it('倍数行距、页边距写小数、标题字号带动二三级、页眉清空', async () => {
    const w = await write('f-override2.docx', { template: 'report', styles: { lineSpacing: 2, margins: { top: 2.5 }, headingSize: 20, header: '' } });
    expect(w.ok, JSON.stringify(w.error)).toBe(true);
    const p = parts('f-override2.docx');
    expect(p.styles).toContain('<w:spacing w:after="120" w:line="480" w:lineRule="auto"/>');
    expect(p.doc).toContain('<w:pgMar w:top="1417" w:right="1440" w:bottom="1440" w:left="1440"');
    expect(heading(p.styles, 1)).toContain('<w:sz w:val="40"/>');
    expect(heading(p.styles, 2)).toContain('<w:sz w:val="32"/>');
    expect(heading(p.styles, 3)).toContain('<w:sz w:val="28"/>');
    expect(p.header).toBe('');
    expect(p.doc).not.toContain('w:headerReference');
  });

  it.each([
    ['不认识的模板', { template: 'fancy' }, 'OFFICE_ERROR', ['default', 'report', 'official']],
    ['不认识的样式键', { styles: { colour: 'red' } }, 'OFFICE_ERROR', ['colour', 'font', 'pageNumbers']],
    ['样式不是对象', { styles: 'size=12' }, 'BAD_INPUT', ['styles', 'font']],
    ['字号超出范围', { styles: { size: 200 } }, 'OFFICE_ERROR', ['size', '5～72']],
    ['行距写成不带单位的字符串', { styles: { lineSpacing: '28' } }, 'OFFICE_ERROR', ['lineSpacing', '28pt']],
    ['页边距超出范围', { styles: { margins: { top: 50 } } }, 'OFFICE_ERROR', ['margins.top', '1～6']],
    ['页边距的边不认识', { styles: { margins: { middle: 2 } } }, 'OFFICE_ERROR', ['middle']],
    ['对齐方式不认识', { styles: { titleAlign: 'right' } }, 'OFFICE_ERROR', ['titleAlign', 'center']],
    ['页码不是布尔值', { styles: { pageNumbers: 'no' } }, 'OFFICE_ERROR', ['pageNumbers', 'true']],
  ])('%s → 报错并把能填什么列出来', async (_label, extra, code, expected) => {
    const w = await write('bad.docx', extra as Record<string, unknown>);
    expect(w.ok).toBe(false);
    expect(w.error?.code).toBe(code);
    for (const s of expected as string[]) expect(w.error?.message).toContain(s);
    expect(existsSync(join(ws, 'bad.docx'))).toBe(false); // 没有落盘一个半成品
  });
});

describe('docx_write — 模板用 python-docx 读回核对', () => {
  const python = detectPython();
  const hasPythonDocx = !!python && spawnSync(python, ['-c', 'import docx'], { stdio: 'ignore' }).status === 0;

  it.skipIf(!hasPythonDocx)('公文模板：页边距、正文字体字号、行距、首行缩进、标题居中，都和设定一致', async () => {
    const w = await write('g-readback.docx', { template: 'official' });
    expect(w.ok, JSON.stringify(w.error)).toBe(true);
    const code = [
      'import json, sys',
      'from docx import Document',
      'from docx.oxml.ns import qn',
      'd = Document(sys.argv[1]); s = d.sections[0]',
      'dd = d.styles.element.find(qn("w:docDefaults"))',
      'rpr = dd.find(qn("w:rPrDefault")).find(qn("w:rPr"))',
      'ppr = dd.find(qn("w:pPrDefault")).find(qn("w:pPr"))',
      'sp = ppr.find(qn("w:spacing")); ind = ppr.find(qn("w:ind"))',
      'h = d.styles["Heading 1"]',
      'def east(r):',
      '    f = r.find(qn("w:rFonts"))',
      '    return f.get(qn("w:eastAsia")) if f is not None else None',
      'print(json.dumps({',
      '  "top": s.top_margin / 36000, "bottom": s.bottom_margin / 36000, "left": s.left_margin / 36000, "right": s.right_margin / 36000,',
      '  "font": east(rpr), "size": int(rpr.find(qn("w:sz")).get(qn("w:val"))) / 2,',
      '  "line": int(sp.get(qn("w:line"))) / 20, "rule": sp.get(qn("w:lineRule")),',
      '  "firstLineChars": ind.get(qn("w:firstLineChars")) if ind is not None else None,',
      '  "h1Align": int(h.paragraph_format.alignment), "h1Size": h.font.size.pt, "h1Font": east(h.element.rPr), "h1Bold": h.font.bold,',
      '  "titlePara": d.paragraphs[0].text, "firstPara": d.paragraphs[1].text,',
      '}))',
    ].join('\n');
    const r = spawnSync(python!, ['-c', code, join(ws, 'g-readback.docx')], { encoding: 'utf-8', env: { ...process.env, PYTHONUTF8: '1' } });
    expect(r.status, r.stderr).toBe(0);
    const got = JSON.parse(r.stdout.trim());
    expect(got.top).toBeCloseTo(37, 0);
    expect(got.bottom).toBeCloseTo(35, 0);
    expect(got.left).toBeCloseTo(28, 0);
    expect(got.right).toBeCloseTo(26, 0);
    expect(got.font).toBe('仿宋_GB2312');
    expect(got.size).toBe(16);
    expect(got.line).toBe(28);
    expect(got.rule).toBe('exact');
    expect(got.firstLineChars).toBe('200');
    expect(got.h1Align).toBe(1); // python-docx 的 WD_ALIGN_PARAGRAPH.CENTER
    expect(got.h1Size).toBe(22);
    expect(got.h1Font).toBe('方正小标宋简体');
    expect(got.h1Bold).toBe(null); // 没设加粗
    expect(got.titlePara).toBe(TITLE);
    expect(got.firstPara).toBe('各部门、各分公司：');
  }, 20000);
});
