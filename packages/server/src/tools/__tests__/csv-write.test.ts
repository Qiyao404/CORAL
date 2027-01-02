import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync } from 'fs';
import { spawnSync } from 'child_process';
import { tmpdir } from 'os';
import { join } from 'path';
import { csvWriteTool } from '../builtin/csv.js';
import { fileReadTool } from '../builtin/file-read.js';
import { fsWriteTool } from '../builtin/fs.js';
import { makeToolContext } from '../types.js';

/**
 * csv_write：给 Excel / WPS 用户的 CSV。
 * 模型用 fs_write 手写的 CSV 常常没有 BOM（Excel 双击打开中文乱码），换行和引号转义全靠自觉。
 * 给程序读的 CSV 仍然是 fs_write（UTF-8 无 BOM，一个字节都不变）。
 */
const tmp = mkdtempSync(join(tmpdir(), 'coral-csvwrite-'));
const ws = join(tmp, 'ws');
beforeAll(() => mkdirSync(ws, { recursive: true }));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const ctx = () => makeToolContext({ workspaceDir: ws });
const PYTHON = process.platform === 'win32' ? 'python' : 'python3';

/** 用 Python 自带的 csv 模块读一遍（和 Excel 一样的 RFC 4180 规则），返回每行的字段数 */
function fieldCounts(file: string): number[] {
  const code = 'import csv, json, sys; print(json.dumps([len(r) for r in csv.reader(open(sys.argv[1], encoding="utf-8-sig", newline=""))]))';
  const r = spawnSync(PYTHON, ['-c', code, file], { encoding: 'utf-8' });
  expect(r.status, r.stderr).toBe(0);
  return JSON.parse(r.stdout.trim());
}

describe('csv_write — 给 Excel / WPS 用户的 CSV', () => {
  it('UTF-8 带 BOM、CRLF 换行；含逗号 / 引号 / 换行的字段按 RFC 4180 加引号，Excel 的规则读出来字段数不变', async () => {
    const json = JSON.stringify({ columns: ['名称', '说明', '数量'], rows: [['甲', '含,逗号', 128.5], ['乙', '含"引号"和\n换行', 7], ['丙', '', null]] });
    const events: any[] = [];
    const w = await csvWriteTool.invoke({ path: 'out/清单.csv', content: json }, makeToolContext({ workspaceDir: ws, emit: e => events.push(e) }));
    expect(w.ok, JSON.stringify(w.error)).toBe(true);
    expect(w.data).toMatchObject({ rows: 4, cells: 12, encoding: 'utf-8 (BOM)', lineEnding: 'CRLF' });
    expect(events.map(e => e.type)).toEqual(['artifact']);

    const raw = readFileSync(join(ws, 'out', '清单.csv'));
    expect([...raw.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]); // 前三字节 EF BB BF
    const text = raw.toString('utf-8');
    expect(text).toContain('\r\n'); // CRLF
    expect(text).toContain('"含,逗号"'); // 逗号 → 加引号
    expect(text).toContain('"含""引号""和\n换行"'); // 引号 → 双写，换行留在引号里
    expect(text).toContain('甲,"含,逗号",128.5\r\n'); // 数字不加引号
    expect(text.split('\n').length).toBe(text.split('\r\n').length + 1); // 换行只多一处：引号里那个
    expect(fieldCounts(join(ws, 'out', '清单.csv'))).toEqual([3, 3, 3, 3]);
  });

  it('Markdown 表格也能写；读回（file_read）时 BOM 不会粘到首列名上', async () => {
    expect((await csvWriteTool.invoke({ path: 'm.csv', content: '| a | b |\n|---|---|\n| 1 | 2 |' }, ctx())).ok).toBe(true);
    const r = await fileReadTool.invoke({ path: 'm.csv' }, ctx());
    expect(r.ok).toBe(true);
    expect(String((r.data as any).text)).toBe('| a | b |\n| --- | --- |\n| 1 | 2 |');
    expect((r.data as any).meta.encoding).toBe('utf-8 (BOM)');
  });

  it('给了多张表只写第一张，并在结果里说明还有几张没写', async () => {
    const w = await csvWriteTool.invoke({ path: 'two.csv', content: '| a |\n|---|\n| 1 |\n\n## 第二张\n| c |\n|---|\n| 3 |' }, ctx());
    expect(w.data).toMatchObject({ rows: 2, sheetsSkipped: 1 });
    expect(w.display).toContain('只写了第一张表');
  });

  it('给程序读的 CSV 不受影响：fs_write 写出来的还是 UTF-8 无 BOM', async () => {
    expect((await fsWriteTool.invoke({ path: 'plain.csv', content: '名称,数量\n甲,1\n' }, ctx())).ok).toBe(true);
    expect([...readFileSync(join(ws, 'plain.csv')).subarray(0, 3)]).toEqual([...Buffer.from('名称').subarray(0, 3)]);
  });

  it('输入不对：路径不是 .csv / .tsv、内容为空 → BAD_INPUT；没有表格 → 说明原因，文件不落盘', async () => {
    expect((await csvWriteTool.invoke({ path: 'a.xlsx', content: '| a |\n|---|\n| 1 |' }, ctx())).error?.code).toBe('BAD_INPUT');
    expect((await csvWriteTool.invoke({ path: 'a.csv', content: '' }, ctx())).error?.code).toBe('BAD_INPUT');
    const noTable = await csvWriteTool.invoke({ path: 'a.csv', content: '没有表格' }, ctx());
    expect(noTable.error?.code).toBe('OFFICE_ERROR');
    expect(noTable.error?.message).toContain('没有找到表格');
    expect(existsSync(join(ws, 'a.csv'))).toBe(false);
  });

  it('权限位 approval、写文件系统、幂等', () => {
    expect(csvWriteTool.permission).toBe('approval');
    expect(csvWriteTool.effects).toEqual({ writesFilesystem: true, idempotent: true });
  });
});
