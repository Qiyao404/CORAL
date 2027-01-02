import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { copyFileSync, mkdtempSync, rmSync, mkdirSync, existsSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { docxReadTool, docxWriteTool } from '../builtin/docx.js';
import { makeToolContext } from '../types.js';
import { ensureDocFixtures } from './make-fixtures.js';
import { readZipEntries } from './zip-peek.js';

const tmp = mkdtempSync(join(tmpdir(), 'coral-docx-'));
const ws = join(tmp, 'ws');
const ctx = () => makeToolContext({ workspaceDir: ws });

// 样本由 scripts/make-doc-fixtures.py 在测试启动时生成到临时目录
beforeAll(async () => {
  mkdirSync(ws, { recursive: true });
  const fixtures = await ensureDocFixtures(join(tmp, 'fixtures'));
  copyFileSync(join(fixtures, 'report.docx'), join(ws, 'report.docx'));
  copyFileSync(join(fixtures, 'tiny.png'), join(ws, 'tiny.png'));
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));


describe('docx_read / docx_write 工具（真实 Word 读写）', () => {
  it('写 → 读 往返：内容一致，产物为真实 OOXML（zip 结构）', async () => {
    const content = '# 会议纪要（浓缩版）\n\n一、会议概况\n本次会议完成了产品评审。\n\n二、议定事项\n- 技术部完成调度优化\n- 产品部输出体验清单';
    const w = await docxWriteTool.invoke({ path: '纪要-浓缩版.docx', content }, ctx());
    expect(w.ok).toBe(true);
    expect((w.data as any).paragraphs).toBeGreaterThan(3);
    expect(existsSync(join(ws, '纪要-浓缩版.docx'))).toBe(true);

    // 真实 OOXML：zip 魔数 PK
    const head = readFileSync(join(ws, '纪要-浓缩版.docx')).subarray(0, 2);
    expect(head.toString('latin1')).toBe('PK');

    const r = await docxReadTool.invoke({ path: '纪要-浓缩版.docx' }, ctx());
    expect(r.ok).toBe(true);
    const text = (r.data as any).text;
    expect(text).toContain('会议纪要（浓缩版）');
    expect(text).toContain('技术部完成调度优化');
    expect((r.data as any).count).toBeGreaterThan(3);
  }, 20000);

  it('Markdown 写成带样式表、编号定义、页脚页码的真 Word：正文里没有 Markdown 记号，也没有空段落', async () => {
    const md = [
      '# 项目周报',
      '',
      '本周完成了**核心模块**的开发，*进度正常*。接口文档见 [说明](https://example.com/docs)，关键函数 `run()` 已稳定。',
      '',
      '## 一、进展',
      '',
      '1. 第一步',
      '2. 第二步',
      '   - 子项甲',
      '3. 第三步',
      '',
      '- 要点一',
      '- 要点二',
      '',
      '1. 第二批第一步',
      '2. 第二批第二步',
      '',
      '### 明细',
      '',
      '| 模块 | 状态 | 备注 |',
      '|:-----|:----:|------|',
      '| 登录 | 完成 | 无 |',
      '| 支付 | 进行中 | 等接口 |',
      '',
      '> 引用一句话。',
      '',
      '```python',
      'def hello():',
      '    print("hi")',
      '```',
      '',
      '收尾段落。',
    ].join('\n');
    const w = await docxWriteTool.invoke({ path: 'out/周报.docx', content: md }, ctx());
    expect(w.ok, JSON.stringify(w.error)).toBe(true);
    expect(w.data).toMatchObject({ tables: 1, images: 0 });
    expect((w.data as any).lists).toBe(3);

    const entries = readZipEntries(readFileSync(join(ws, 'out', '周报.docx')));
    // 前提：这些部件以前根本不存在（旧实现只写 document.xml，标题样式引用了一个没有定义的样式表）
    expect(Object.keys(entries)).toEqual(expect.arrayContaining(['word/styles.xml', 'word/numbering.xml', 'word/footer1.xml', 'word/settings.xml']));
    const doc = entries['word/document.xml'].toString('utf-8');
    expect(doc).toContain('w:pStyle w:val="Heading1"');
    expect(doc).toContain('w:pStyle w:val="Heading2"');
    expect(doc).toContain('<w:tblStyle w:val="TableGrid"/>');
    expect(doc).toContain('<w:shd w:val="clear" w:color="auto" w:fill="D9E2F3"/>'); // 表头底色
    // 表头一行真的加粗（在第一个 <w:tr> 里找 <w:b/>）
    expect(doc.slice(doc.indexOf('<w:tr>'), doc.indexOf('</w:tr>'))).toContain('<w:b/>');
    expect(doc).toContain('<w:numPr><w:ilvl w:val="1"/><w:numId w:val="');
    // 加粗进了 Word 的加粗属性，而不是字面星号
    expect(doc).toMatch(/<w:r><w:rPr><w:b\/><w:bCs\/><\/w:rPr><w:t xml:space="preserve">核心模块<\/w:t><\/w:r>/);
    expect(doc).toContain('<w:hyperlink r:id=');
    expect(doc).toContain('w:val="CodeBlock"');
    expect(doc).toContain('w:val="Quote"');
    expect(doc).not.toContain('**'); // 加粗进了 w:b，不再是字面星号
    expect(doc).not.toContain('|---'); // 表格进了 w:tbl
    expect(doc).not.toContain('```');
    expect(doc).not.toMatch(/<w:p\/>|<w:p><\/w:p>/); // 没有空段落
    expect(entries['word/footer1.xml'].toString('utf-8')).toContain('NUMPAGES');
    expect(entries['word/styles.xml'].toString('utf-8')).toContain('w:styleId="TableGrid"');

    // 读回：结构都在
    const r = await docxReadTool.invoke({ path: 'out/周报.docx' }, ctx());
    expect(r.ok).toBe(true);
    const d = r.data as any;
    expect(d.title).toBe('项目周报');
    expect(d.text).toContain('# 项目周报');
    expect(d.text).toContain('## 一、进展');
    expect(d.text).toContain('### 明细');
    expect(d.text).toContain('本周完成了**核心模块**的开发，*进度正常*。');
    expect(d.text).toContain('1. 第一步');
    expect(d.text).toContain('  - 子项甲');
    expect(d.text).toContain('3. 第三步');
    // 两个独立的有序列表各用一个编号实例：第二批从 1 重新数，而不是接着上一批数成 4、5
    expect(d.text).toContain('1. 第二批第一步');
    expect(d.text).toContain('2. 第二批第二步');
    expect(d.text).toContain('| 模块 | 状态 | 备注 |');
    expect(d.text).toContain('| 支付 | 进行中 | 等接口 |');
    expect(d.text).toContain('```\ndef hello():\n    print("hi")\n```'); // 代码块缩进原样保留
    expect(d.meta.tables).toBe(1);
    expect(d.meta.footers.join(' ')).toContain('页');
  }, 20000);

  it('图片：工作区里的相对路径图片嵌进包里；缺失的图片降级成一行说明，不报错也不静默吞掉', async () => {
    const w = await docxWriteTool.invoke({ path: '带图.docx', content: '# 配图\n\n![示意图](tiny.png)\n\n![缺失的图](nope.png)' }, ctx());
    expect(w.ok).toBe(true);
    expect((w.data as any).images).toBe(1);
    const entries = readZipEntries(readFileSync(join(ws, '带图.docx')));
    expect(Object.keys(entries)).toContain('word/media/image1.png');
    expect(entries['[Content_Types].xml'].toString('utf-8')).toContain('image/png');

    const r = await docxReadTool.invoke({ path: '带图.docx' }, ctx());
    const d = r.data as any;
    expect(d.meta.images).toEqual([expect.objectContaining({ name: 'image1.png', width: 4, height: 4 })]);
    expect(d.text).toContain('[图片缺失：nope.png]');
  }, 20000);

  it('docx_read 读真 Word 样本：标题层级、多级列表、表格、批注、脚注、页眉页脚、修订计数', async () => {
    const r = await docxReadTool.invoke({ path: 'report.docx' }, ctx());
    expect(r.ok).toBe(true);
    const d = r.data as any;
    expect(d.title).toBe('2026 年第四季度经营简报');
    expect(d.count).toBe(25); // 非空段落数（样本里表格多了一行"中间空格"的）
    expect(d.text).toContain('# 2026 年第四季度经营简报');
    expect(d.text).toContain('## *重点地区*');
    expect(d.text).toContain('### 展望');        // 样式名叫 heading 3、没设大纲级别
    expect(d.text).toContain('### 自定义小节');  // 自定义样式名、只设了大纲级别
    expect(d.text).toContain('- 华东：增长最快');   // 编号挂在样式上
    expect(d.text).toContain('  - 深圳：略降');    // 编号挂在段落上，二级缩进
    expect(d.text).toContain('  a) 续约');         // 二级小写字母
    expect(d.text).toContain('三、第三项起数');     // 实例改了起始号
    expect(d.text).toContain('| 合计 |  | 980 |');  // 跨两列的单元格
    expect(d.text).toContain('[批注0] “需要核对的数字” 李四：这个数字请再核对一次');
    expect(d.text).toContain('[^1] 数据口径见附注');
    expect(d.meta.headers).toEqual(['内部资料']);
    expect(d.meta.tables).toBe(1);
    expect(d.meta.revisions).toEqual({ ins: 1, del: 1 });
    expect(d.notes.join(' ')).toContain('新增 1 处、删除 1 处');
  }, 20000);

  it('非 .docx 输出路径 / 空 content / 超过 10MB → BAD_INPUT；docx_read 非 .docx 时指向 file_read', async () => {
    expect((await docxWriteTool.invoke({ path: 'a.txt', content: 'x' }, ctx())).error?.code).toBe('BAD_INPUT');
    expect((await docxWriteTool.invoke({ path: 'a.docx', content: '' }, ctx())).error?.code).toBe('BAD_INPUT');
    expect((await docxWriteTool.invoke({ path: 'a.docx', content: 'x'.repeat(10 * 1024 * 1024 + 1) }, ctx())).error?.code).toBe('BAD_INPUT');
    const wrong = await docxReadTool.invoke({ path: 'data.xlsx' }, ctx());
    expect(wrong.error?.code).toBe('BAD_INPUT');
    expect(wrong.error?.message).toContain('file_read');
  });

  it('读不存在的文件 → 明确错误；越界 → PATH_ESCAPE', async () => {
    const miss = await docxReadTool.invoke({ path: 'ghost.docx' }, ctx());
    expect(miss.ok).toBe(false);
    expect(miss.error?.message).toContain('不存在');

    const escape = await docxReadTool.invoke({ path: '../out.docx' }, ctx());
    expect(escape.error?.code).toBe('PATH_ESCAPE');
  });

  it('权限位：读 auto / 写 approval', () => {
    expect(docxReadTool.permission).toBe('auto');
    expect(docxWriteTool.permission).toBe('approval');
  });
});
