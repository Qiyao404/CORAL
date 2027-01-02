import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { xlsxWriteTool } from '../builtin/xlsx.js';
import { fileReadTool } from '../builtin/file-read.js';
import { makeToolContext } from '../types.js';
import { readZipEntries } from './zip-peek.js';

/**
 * xlsx_write：Markdown 表格 / JSON → 真正的 .xlsx（纯标准库）。
 * 以前"写 Excel"没有一条走得通：fs_write 往 .xlsx 里写的是改了扩展名的文本（现在被拦下），
 * code-exec 的沙箱不允许写文件。
 */
const tmp = mkdtempSync(join(tmpdir(), 'coral-xlsx-'));
const ws = join(tmp, 'ws');
beforeAll(() => mkdirSync(ws, { recursive: true }));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const ctx = () => makeToolContext({ workspaceDir: ws });
const MD = [
  '# 销售',
  '| 门店 | 营收（万元） | 日期 | 同比 | 备注 |',
  '|---|---:|---|---|---|',
  '| 城东店 | 128.5 | 2026-12-01 | 12.5% | 正常 |',
  '| 城西店 | 96.2 | 2026-12-02 | -3% | 盘点后调整 |',
  '| 合计 | =B2+B3 | 2026-12-31 23:59 |  |  |',
  '',
  '## 库存',
  '| 品类 | 件数 |',
  '|---|---|',
  '| A | 1,234 |',
  '| B | 007 |',
].join('\n');

describe('xlsx_write — 从 Markdown / JSON 生成真 Excel', () => {
  it('Markdown → .xlsx：两张表；部件齐全；表头加粗带底色、冻结首行、自动筛选；数字 / 日期 / 百分比 / 公式各按类型写', async () => {
    const events: any[] = [];
    const w = await xlsxWriteTool.invoke({ path: 'out/销售.xlsx', content: MD }, makeToolContext({ workspaceDir: ws, emit: e => events.push(e) }));
    expect(w.ok, JSON.stringify(w.error)).toBe(true);
    expect(w.data).toMatchObject({ sheets: 2, rows: 7, sheetNames: ['销售', '库存'] });
    expect(w.display).toContain('2 张表');
    expect(existsSync(join(ws, 'out', '销售.xlsx'))).toBe(true);
    expect(events.map(e => e.type)).toEqual(['artifact']);
    expect(events[0].payload).toMatchObject({ name: '销售.xlsx', rel: 'out/销售.xlsx', type: 'file', action: 'create' });

    const entries = readZipEntries(readFileSync(join(ws, 'out', '销售.xlsx')));
    const names = Object.keys(entries);
    expect(names).toEqual(expect.arrayContaining(['xl/workbook.xml', 'xl/styles.xml', 'xl/worksheets/sheet1.xml', 'xl/worksheets/sheet2.xml', '[Content_Types].xml']));
    expect(entries['[Content_Types].xml'].toString('utf-8')).toContain('spreadsheetml.sheet.main+xml');
    expect(entries['xl/workbook.xml'].toString('utf-8')).toContain('<sheet name="销售" sheetId="1" r:id="rId1"/>');
    expect(entries['xl/workbook.xml'].toString('utf-8')).toContain('<sheet name="库存" sheetId="2" r:id="rId2"/>');

    const sheet = entries['xl/worksheets/sheet1.xml'].toString('utf-8');
    expect(sheet).toContain('<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>');
    expect(sheet).toContain('<autoFilter ref="A1:E4"/>');
    expect(sheet).toContain('<c r="A1" s="1" t="inlineStr"><is><t xml:space="preserve">门店</t></is></c>'); // 表头：加粗 + 底色的样式
    expect(sheet).toContain('<c r="B2"><v>128.5</v></c>'); // 数字
    expect(sheet).toContain('<c r="C2" s="2"><v>46357</v></c>'); // 日期：2026-12-01 的序列号 + 日期格式
    expect(sheet).toContain('<c r="D2" s="4"><v>0.125</v></c>'); // 百分比
    expect(sheet).toContain('<c r="D3" s="4"><v>-0.03</v></c>');
    expect(sheet).toContain('<c r="B4"><f>B2+B3</f></c>'); // 公式
    expect(sheet).toContain('<c r="C4" s="3"><v>46387.999306</v></c>'); // 日期时间：2026-12-31 23:59 的序列号
    expect(sheet).not.toContain('<c r="D4"'); // 空格子不写
    const sheet2 = entries['xl/worksheets/sheet2.xml'].toString('utf-8');
    expect(sheet2).toContain('<c r="B2"><v>1234</v></c>'); // 千分位的逗号去掉，按数字写
    expect(sheet2).toContain('<c r="B3" t="inlineStr"><is><t xml:space="preserve">007</t></is></c>'); // 前导零按文字，不会变成 7
    const styles = entries['xl/styles.xml'].toString('utf-8');
    expect(styles).toContain('formatCode="yyyy\\-mm\\-dd"');
    expect(styles).toContain('formatCode="0.##%"');
  }, 20000);

  it('读回核对（file_read）：表头、数字、日期、百分比、公式、文字都在原来的格子里', async () => {
    expect((await xlsxWriteTool.invoke({ path: 'back.xlsx', content: MD }, ctx())).ok).toBe(true);
    const r = await fileReadTool.invoke({ path: 'back.xlsx' }, ctx());
    expect(r.ok).toBe(true);
    const text = String((r.data as any).text);
    expect(text).toContain('| 门店 | 营收（万元） | 日期 | 同比 | 备注 |');
    expect(text).toContain('| 城东店 | 128.5 | 2026-12-01 | 12.5% | 正常 |');
    expect(text).toContain('| 城西店 | 96.2 | 2026-12-02 | -3% | 盘点后调整 |');
    expect(text).toContain('| 合计 | =B2+B3 | 2026-12-31 23:59:00 |  |  |');
    expect(text).toContain('# Sheet：库存');
    expect(text).toContain('| A | 1234 |');
    expect(text).toContain('| B | 007 |');
  }, 20000);

  it('JSON 输入：多张表；表名重复的自动编号、带非法字符的清洗掉；布尔与小数按 Excel 认的写法', async () => {
    const json = JSON.stringify({ sheets: [
      { name: '数据', columns: ['a', 'b'], rows: [[1, 2.5], [true, 0.00001], [null, 'x']] },
      { name: '数据', rows: [[1]] },
      { name: 'a/b:c?', rows: [[1]] },
    ] });
    const w = await xlsxWriteTool.invoke({ path: 'j.xlsx', content: json }, ctx());
    expect(w.ok, JSON.stringify(w.error)).toBe(true);
    expect((w.data as any).sheetNames).toEqual(['数据', '数据 (2)', 'a b c']);
    const entries = readZipEntries(readFileSync(join(ws, 'j.xlsx')));
    const sheet = entries['xl/worksheets/sheet1.xml'].toString('utf-8');
    expect(sheet).toContain('<c r="A1" s="1" t="inlineStr"><is><t xml:space="preserve">a</t></is></c>');
    expect(sheet).toContain('<c r="A2"><v>1</v></c>');
    expect(sheet).toContain('<c r="B2"><v>2.5</v></c>');
    expect(sheet).toContain('<c r="A3" t="b"><v>1</v></c>'); // 布尔
    expect(sheet).toContain('<c r="B3"><v>1E-5</v></c>'); // 科学计数法：大写 E、指数不带前导零
    expect(sheet).not.toContain('<c r="A4"'); // null → 空格子
  }, 20000);

  it('输入不对：路径不是 .xlsx / 内容为空 → BAD_INPUT；没有表格或 JSON 写坏了 → 明确说明原因，文件不落盘', async () => {
    const badPath = await xlsxWriteTool.invoke({ path: 'a.txt', content: '| a |\n|---|\n| 1 |' }, ctx());
    expect(badPath.error?.code).toBe('BAD_INPUT');
    expect(badPath.error?.message).toContain('.xlsx');
    const empty = await xlsxWriteTool.invoke({ path: 'a.xlsx', content: '  ' }, ctx());
    expect(empty.error?.code).toBe('BAD_INPUT');
    const noTable = await xlsxWriteTool.invoke({ path: 'a.xlsx', content: '这里没有表格' }, ctx());
    expect(noTable.ok).toBe(false);
    expect(noTable.error?.code).toBe('OFFICE_ERROR');
    expect(noTable.error?.message).toContain('没有找到表格');
    const brokenJson = await xlsxWriteTool.invoke({ path: 'a.xlsx', content: '{"sheets": [' }, ctx());
    expect(brokenJson.ok).toBe(false);
    expect(existsSync(join(ws, 'a.xlsx'))).toBe(false);
  }, 20000);

  it('权限位 approval、写文件系统、幂等；越界 → PATH_ESCAPE', async () => {
    expect(xlsxWriteTool.permission).toBe('approval');
    expect(xlsxWriteTool.effects).toEqual({ writesFilesystem: true, idempotent: true });
    const escape = await xlsxWriteTool.invoke({ path: '../out.xlsx', content: MD }, ctx());
    expect(escape.error?.code).toBe('PATH_ESCAPE');
  });
});
