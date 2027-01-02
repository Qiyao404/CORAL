import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, copyFileSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { fsListTool, fsReadTool, fsWriteTool, fsEditTool } from '../builtin/fs.js';
import { makeToolContext } from '../types.js';
import { ensureDocFixtures } from './make-fixtures.js';

const tmp = mkdtempSync(join(tmpdir(), 'coral-fstools-'));
const ws = join(tmp, 'ws');
// 文档样本由 scripts/make-doc-fixtures.py 在测试启动时生成到临时目录
const FIXTURES = join(tmp, 'fixtures');
beforeAll(async () => {
  mkdirSync(join(ws, 'docs'), { recursive: true });
  writeFileSync(join(ws, 'readme.md'), '# Title\n\nhello world\n', 'utf-8');
  writeFileSync(join(ws, 'docs', 'a.txt'), 'alpha\nbeta\ngamma\n', 'utf-8');
  await ensureDocFixtures(FIXTURES);
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const ctx = () => makeToolContext({ workspaceDir: ws });

describe('fs_list / fs_read（auto 权限）', () => {
  it('fs_list 根目录与递归', async () => {
    const r = await fsListTool.invoke({}, ctx());
    expect(r.ok).toBe(true);
    const names = (r.data as any).entries.map((e: any) => e.path);
    expect(names).toContain('readme.md');
    expect(names).toContain('docs');

    const rec = await fsListTool.invoke({ recursive: true }, ctx());
    const recNames = (rec.data as any).entries.map((e: any) => e.path);
    expect(recNames).toContain('docs/a.txt');
  });

  it('fs_read 正常读取与截断标记', async () => {
    const r = await fsReadTool.invoke({ path: 'docs/a.txt' }, ctx());
    expect(r.ok).toBe(true);
    expect((r.data as any).content).toContain('alpha');

    const big = 'y'.repeat(300 * 1024);
    await fsWriteTool.invoke({ path: 'big.txt', content: big }, ctx());
    const trunc = await fsReadTool.invoke({ path: 'big.txt' }, ctx());
    expect((trunc.data as any).truncated).toBe(true);
  });

  it('fs_read 二进制 → binary 标记', async () => {
    writeFileSync(join(ws, 'bin.dat'), Buffer.from([0x00, 0x01, 0x02, 0x00]));
    const r = await fsReadTool.invoke({ path: 'bin.dat' }, ctx());
    expect(r.ok).toBe(true);
    expect((r.data as any).binary).toBe(true);
  });

  it('fs_read 按文件魔数识别 PDF / Excel / 图片 / 压缩包：带类型返回，并指向 file_read', async () => {
    copyFileSync(join(FIXTURES, 'mini.pdf'), join(ws, 'mini.pdf'));
    // 前提：这个 PDF 前 8KB 里没有 NUL，旧的"看 NUL"判定会把它当文本读出一堆 PDF 语法
    expect(readFileSync(join(ws, 'mini.pdf')).subarray(0, 8192).includes(0)).toBe(false);
    const pdf = (await fsReadTool.invoke({ path: 'mini.pdf' }, ctx())).data as any;
    expect(pdf.binary).toBe(true);
    expect(pdf.binaryKind).toBe('pdf');
    expect(pdf.content).toBeUndefined();
    expect(pdf.note).toContain('file_read');

    for (const [name, kind] of [['sales.xlsx', 'xlsx'], ['tiny.png', 'image'], ['bundle.zip', 'zip'], ['legacy.doc', 'ole']] as const) {
      copyFileSync(join(FIXTURES, name), join(ws, name));
      const d = (await fsReadTool.invoke({ path: name }, ctx())).data as any;
      expect(d.binary, name).toBe(true);
      expect(d.binaryKind, name).toBe(kind);
      expect(d.note, name).toContain('file_read');
    }
  });

  it('fs_read 编码识别：GBK、带 BOM 的 UTF-8、UTF-16 都读成正确的文字', async () => {
    for (const name of ['gbk_sales.csv', 'bom_sales.csv', 'utf16_notes.txt']) copyFileSync(join(FIXTURES, name), join(ws, name));
    const gbk = (await fsReadTool.invoke({ path: 'gbk_sales.csv' }, ctx())).data as any;
    expect(gbk.binary).toBeUndefined(); // 前提：没被当成二进制
    expect(gbk.encoding).toBe('gb18030');
    expect(gbk.content).toContain('城东店,128.5');
    expect(gbk.content).not.toContain('\uFFFD');

    const bom = (await fsReadTool.invoke({ path: 'bom_sales.csv' }, ctx())).data as any;
    expect(bom.encoding).toBe('utf-8 (BOM)');
    expect(bom.content.startsWith('门店,营收')).toBe(true); // BOM 不再粘在首列名前面

    const u16 = (await fsReadTool.invoke({ path: 'utf16_notes.txt' }, ctx())).data as any;
    expect(u16.binary).toBeUndefined(); // 前提：ASCII 后面跟 NUL，没被当成二进制
    expect(u16.content).toContain('UTF-16 带BOM 的说明');

    const plain = (await fsReadTool.invoke({ path: 'docs/a.txt' }, ctx())).data as any;
    expect(plain.encoding).toBe('utf-8');
    expect(plain.undecodableBytes).toBeUndefined();
  });

  it('fs_read 扩展名像二进制但内容是文本：按文本读出，并提示扩展名不对', async () => {
    writeFileSync(join(ws, 'fake.docx'), '只是改了扩展名的文字', 'utf-8');
    const d = (await fsReadTool.invoke({ path: 'fake.docx' }, ctx())).data as any;
    expect(d.binary).toBeUndefined();
    expect(d.content).toBe('只是改了扩展名的文字');
    expect(d.note).toContain('扩展名是 .docx');
  });

  it('未绑定工作区 → NO_WORKSPACE；越界 → PATH_ESCAPE', async () => {
    const noWs = await fsListTool.invoke({}, makeToolContext());
    expect(noWs.error?.code).toBe('NO_WORKSPACE');

    const escape = await fsReadTool.invoke({ path: '../../etc/passwd' }, ctx());
    expect(escape.error?.code).toBe('PATH_ESCAPE');
  });
});

describe('fs_write / fs_edit（approval 权限 + diff 产出）', () => {
  it('fs_write 拒绝二进制文档扩展名并指向正确的工具，文件不落盘；文本扩展名不受影响', async () => {
    const docx = await fsWriteTool.invoke({ path: '报告.docx', content: '# 标题\n正文' }, ctx());
    expect(docx.error?.code).toBe('BAD_INPUT');
    expect(docx.error?.message).toContain('docx_write');
    expect(existsSync(join(ws, '报告.docx'))).toBe(false); // 前提：假 .docx 确实没被写出来

    const xlsx = await fsWriteTool.invoke({ path: '数据.xlsx', content: 'a,b\n1,2\n' }, ctx());
    expect(xlsx.error?.code).toBe('BAD_INPUT');
    expect(xlsx.error?.message).toContain('xlsx_write');
    expect(xlsx.error?.message).toContain('CSV');

    const pdf = await fsWriteTool.invoke({ path: '报告.pdf', content: '随便一段文字' }, ctx());
    expect(pdf.error?.code).toBe('BAD_INPUT');
    expect(pdf.error?.message).toContain('pdf_write');

    const legacy = await fsWriteTool.invoke({ path: '旧格式.doc', content: '随便一段文字' }, ctx());
    expect(legacy.error?.code).toBe('BAD_INPUT');
    expect(legacy.error?.message).toContain('docx_write');
    expect(existsSync(join(ws, '旧格式.doc'))).toBe(false);

    const csv = await fsWriteTool.invoke({ path: '数据.csv', content: 'a,b\n1,2\n' }, ctx());
    expect(csv.ok).toBe(true);
    expect(readFileSync(join(ws, '数据.csv'), 'utf-8')).toBe('a,b\n1,2\n'); // 给程序读的 CSV：UTF-8 无 BOM，一个字节不变
  });

  it('fs_edit 拒绝二进制文件：按文本替换会把它改坏，所以原样不动', async () => {
    copyFileSync(join(FIXTURES, 'sales.xlsx'), join(ws, 'edit-target.xlsx'));
    const before = readFileSync(join(ws, 'edit-target.xlsx'));
    const r = await fsEditTool.invoke({ path: 'edit-target.xlsx', old_text: 'x', new_text: 'y' }, ctx());
    expect(r.error?.code).toBe('BAD_INPUT');
    expect(r.error?.message).toContain('fs_edit 只能改文本文件');
    expect(readFileSync(join(ws, 'edit-target.xlsx')).equals(before)).toBe(true);
  });

  it('新建文件 → created:true 无 diff', async () => {
    const r = await fsWriteTool.invoke({ path: 'notes/new.md', content: 'first\n' }, ctx());
    expect(r.ok).toBe(true);
    expect((r.data as any).created).toBe(true);
    expect((r.data as any).diff).toBe('');
  });

  it('覆盖已有文件 → 产出 unified diff', async () => {
    const r = await fsWriteTool.invoke(
      { path: 'readme.md', content: '# Title\n\nhello CORAL\n' },
      ctx()
    );
    expect(r.ok).toBe(true);
    expect((r.data as any).created).toBe(false);
    const diff = (r.data as any).diff as string;
    expect(diff).toContain('-hello world');
    expect(diff).toContain('+hello CORAL');
  });

  it('fs_edit 唯一匹配替换 + diff；多处匹配需 replace_all', async () => {
    writeFileSync(join(ws, 'multi.txt'), 'x\nFOO\ny\nFOO\nz\n', 'utf-8');
    const amb = await fsEditTool.invoke({ path: 'multi.txt', old_text: 'FOO', new_text: 'BAR' }, ctx());
    expect(amb.error?.code).toBe('MATCH_AMBIGUOUS');

    const ok = await fsEditTool.invoke(
      { path: 'multi.txt', old_text: 'FOO', new_text: 'BAR', replace_all: true },
      ctx()
    );
    expect(ok.ok).toBe(true);
    expect((ok.data as any).replacements).toBe(2);
    expect((ok.data as any).diff).toContain('+BAR');

    const single = await fsEditTool.invoke(
      { path: 'docs/a.txt', old_text: 'beta', new_text: 'BETA' },
      ctx()
    );
    expect(single.ok).toBe(true);
    expect((single.data as any).replacements).toBe(1);
  });

  it('fs_edit 保存含替换标记的脚本时按原文字面写入，与审批预览一致', async () => {
    const path = 'page.html';
    const before = '<code>旧值</code>';
    writeFileSync(join(ws, path), before);
    const result = await fsEditTool.invoke({ path, old_text: '旧值', new_text: '$& $$' }, ctx());
    expect(result.ok).toBe(true);
    expect(readFileSync(join(ws, path), 'utf8')).toBe('<code>$& $$</code>');
  });

  it('同一文件多处编辑按同一份原文匹配，冲突或依赖前一次结果时整批不写', async () => {
    const path = 'edits.txt';
    const before = '甲乙丙丁';
    writeFileSync(join(ws, path), before);
    const edit = (text: string) => fsEditTool.invoke({ path, old_text: '甲乙', new_text: '初稿', additional_edits: [{ old_text: text, new_text: '后半' }] }, ctx());
    expect((await edit('乙丙')).error?.code).toBe('MATCH_AMBIGUOUS');
    expect((await edit('初稿')).error?.code).toBe('MATCH_NOT_FOUND');
    expect(readFileSync(join(ws, path), 'utf8')).toBe(before);
    expect((await edit('丙丁')).data).toMatchObject({ replacements: 2 });
    expect(readFileSync(join(ws, path), 'utf8')).toBe('初稿后半');
  });

  it('fs_edit 未命中 → MATCH_NOT_FOUND；空 old_text → BAD_INPUT', async () => {
    const miss = await fsEditTool.invoke({ path: 'readme.md', old_text: 'nope', new_text: 'x' }, ctx());
    expect(miss.error?.code).toBe('MATCH_NOT_FOUND');

    const empty = await fsEditTool.invoke({ path: 'readme.md', old_text: '', new_text: 'x' }, ctx());
    expect(empty.error?.code).toBe('BAD_INPUT');
  });

  it('写入路径越界被守卫拦截', async () => {
    const r = await fsWriteTool.invoke({ path: '../evil.txt', content: 'x' }, ctx());
    expect(r.error?.code).toBe('PATH_ESCAPE');
  });
});

describe('fs_write 的编码与换行选项（给记事本 / Excel / 老系统用的文件）', () => {
  it('utf-8-sig 带 BOM、crlf 换行；gb18030 按对应编码读回一致；不传参数照旧（UTF-8 无 BOM，内容一个字节不改）', async () => {
    const content = '名称,营收\r\n城东店,128.5\n';
    const sig = await fsWriteTool.invoke({ path: 'sig.csv', content, encoding: 'utf-8-sig', newline: 'crlf' }, ctx());
    expect(sig.ok, JSON.stringify(sig.error)).toBe(true);
    const sigBytes = readFileSync(join(ws, 'sig.csv'));
    expect([...sigBytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]); // 前提：确实带上了 BOM
    expect(sigBytes.toString('utf-8')).toContain('名称,营收\r\n城东店,128.5\r\n'); // 换行统一成 CRLF（原来的 LF 也改了）

    const gb = await fsWriteTool.invoke({ path: 'gb.csv', content, encoding: 'gb18030', newline: 'lf' }, ctx());
    expect(gb.ok, JSON.stringify(gb.error)).toBe(true);
    const back = await fsReadTool.invoke({ path: 'gb.csv' }, ctx());
    expect((back.data as any).content).toBe('名称,营收\n城东店,128.5\n');
    expect(String((back.data as any).encoding)).toMatch(/gb/i);

    const plain = await fsWriteTool.invoke({ path: 'plain.txt', content: '甲\r\n乙\n' }, ctx());
    expect(plain.ok).toBe(true);
    const pb = readFileSync(join(ws, 'plain.txt'));
    expect([...pb.subarray(0, 3)]).not.toEqual([0xef, 0xbb, 0xbf]);
    expect(pb.toString('utf-8')).toBe('甲\r\n乙\n'); // 默认路径不做任何转换
  });

  it('不认识的 encoding / newline → BAD_INPUT，不落盘', async () => {
    const a = await fsWriteTool.invoke({ path: 'bad.txt', content: 'x', encoding: 'utf-32' }, ctx());
    expect(a.ok).toBe(false);
    expect(a.error?.code).toBe('BAD_INPUT');
    expect(a.error?.message).toContain('utf-8-sig');
    const b = await fsWriteTool.invoke({ path: 'bad.txt', content: 'x', newline: 'cr' }, ctx());
    expect(b.ok).toBe(false);
    expect(b.error?.message).toContain('crlf');
    expect(existsSync(join(ws, 'bad.txt'))).toBe(false);
  });
});

describe('fs_write 的编码与换行选项（给记事本 / Excel / 老系统用的文件）', () => {
  it('utf-8-sig 带 BOM、crlf 换行；gb18030 按对应编码读回一致；不传参数照旧（UTF-8 无 BOM，内容一个字节不改）', async () => {
    const content = '名称,营收\r\n城东店,128.5\n';
    const sig = await fsWriteTool.invoke({ path: 'sig.csv', content, encoding: 'utf-8-sig', newline: 'crlf' }, ctx());
    expect(sig.ok, JSON.stringify(sig.error)).toBe(true);
    const sigBytes = readFileSync(join(ws, 'sig.csv'));
    expect([...sigBytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]); // 前提：确实带上了 BOM
    expect(sigBytes.toString('utf-8')).toContain('名称,营收\r\n城东店,128.5\r\n'); // 换行统一成 CRLF（原来的 LF 也改了）

    const gb = await fsWriteTool.invoke({ path: 'gb.csv', content, encoding: 'gb18030', newline: 'lf' }, ctx());
    expect(gb.ok, JSON.stringify(gb.error)).toBe(true);
    const back = await fsReadTool.invoke({ path: 'gb.csv' }, ctx());
    expect((back.data as any).content).toBe('名称,营收\n城东店,128.5\n');
    expect(String((back.data as any).encoding)).toMatch(/gb/i);

    const plain = await fsWriteTool.invoke({ path: 'plain.txt', content: '甲\r\n乙\n' }, ctx());
    expect(plain.ok).toBe(true);
    const pb = readFileSync(join(ws, 'plain.txt'));
    expect([...pb.subarray(0, 3)]).not.toEqual([0xef, 0xbb, 0xbf]);
    expect(pb.toString('utf-8')).toBe('甲\r\n乙\n'); // 默认路径不做任何转换
  });

  it('不认识的 encoding / newline → BAD_INPUT，不落盘', async () => {
    const a = await fsWriteTool.invoke({ path: 'bad.txt', content: 'x', encoding: 'utf-32' }, ctx());
    expect(a.ok).toBe(false);
    expect(a.error?.code).toBe('BAD_INPUT');
    expect(a.error?.message).toContain('utf-8-sig');
    const b = await fsWriteTool.invoke({ path: 'bad.txt', content: 'x', newline: 'cr' }, ctx());
    expect(b.ok).toBe(false);
    expect(b.error?.message).toContain('crlf');
    expect(existsSync(join(ws, 'bad.txt'))).toBe(false);
  });
});
