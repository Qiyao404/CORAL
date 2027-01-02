import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { expect, it } from 'vitest';
import { runScript, SKILLS_ROOT, tempDir } from './helpers/script-harness.js';

const script = join(SKILLS_ROOT, 'csv-insight/scripts/main.mjs');

it('同列数的 CSV 和同一份输入并发执行各有独立报告，旧文件保留', async () => {
  const { dir, cleanup } = tempDir('coral-csv-');
  try {
    const old = join(dir, 'csv-insight_3cols.md');
    writeFileSync(old, '旧结果');
    writeFileSync(join(dir, '甲.csv'), '日期,交付数,负责人\n周一,12,张\n周二,8,王\n周三,14,张');
    writeFileSync(join(dir, '乙.csv'), '环节,耗时,状态\n汇总,30,完成\n复核,18,完成');
    const files = ['甲.csv', '乙.csv', '甲.csv'];
    const results = await Promise.all(files.map(path => runScript(script, { path }, { CORAL_OUTPUT_DIR: dir })));
    expect(results.map(r => [r.ok, r.columns, r.rows])).toEqual([[true, 3, 3], [true, 3, 2], [true, 3, 3]]);
    expect(new Set(results.map(r => r.md_path)).size).toBe(3);
    expect(readFileSync(old, 'utf8')).toBe('旧结果');
    results.forEach(({ md_path, rows }, i) => {
      expect(md_path).toBe(join(dir, basename(md_path)));
      expect(basename(md_path)).toContain(files[i].slice(0, -4));
      const report = readFileSync(md_path, 'utf8');
      expect(report).toContain(files[i]);
      expect(report).toContain('数据行: ' + rows + ' | 列数: 3');
      expect(report).toContain(i === 1 ? '耗时' : '交付数');
    });
  } finally { cleanup(); }
});

it('报告的绝对路径只留在返回值，竖线和带换行的单元格不拆散表格', async () => {
  const { dir, cleanup } = tempDir('coral-csv-');
  try {
    const path = join(dir, '记录.csv');
    writeFileSync(path, '\uFEFF项目|名称,说明\r\n甲,"第一行\r\n第二行|注"');
    const result = await runScript(script, { path }, { CORAL_OUTPUT_DIR: dir });
    expect(result).toMatchObject({ ok: true, rows: 1, columns: 2 });
    const report = readFileSync(result.md_path, 'utf8');
    expect(report).not.toContain(dir);
    expect(report).toContain('项目\\|名称');
    expect(report).toContain('第一行 第二行\\|注');
  } finally { cleanup(); }
});

it('GBK 保存的 CSV（中文 Windows 上 Excel 导出的常见形态）也能读：列名不是乱码，报告里写明编码', async () => {
  const { dir, cleanup } = tempDir('coral-csv-');
  try {
    // 用 Python 现编码出 GBK 字节（Node 自带解码器、不带编码器）
    const py = spawnSync(process.platform === 'win32' ? 'python' : 'python3', ['-c', 'import sys; sys.stdout.buffer.write(sys.stdin.buffer.read().decode("utf-8").encode("gbk"))'],
      { input: '门店,营收\n城东店,128.5\n城西店,96.2\n' });
    expect(py.status, py.stderr?.toString()).toBe(0);
    expect(() => new TextDecoder('utf-8', { fatal: true }).decode(py.stdout)).toThrow(); // 前提：这串字节确实不是 UTF-8
    const path = join(dir, '销售.csv');
    writeFileSync(path, py.stdout);
    const result = await runScript(script, { path }, { CORAL_OUTPUT_DIR: dir });
    expect(result).toMatchObject({ ok: true, rows: 2, columns: 2, encoding: 'gb18030' });
    expect(result.columnStats.map((c: any) => c.name)).toEqual(['门店', '营收']);
    expect(result.columnStats[1].stats).toMatchObject({ min: 96.2, max: 128.5 });
    expect(readFileSync(result.md_path, 'utf8')).toContain('编码: gb18030');
  } finally { cleanup(); }
});
