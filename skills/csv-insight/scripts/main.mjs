#!/usr/bin/env node
/**
 * M4-2 csv-insight：本地 CSV 数据画像（行列/类型/数值范围/缺失值/极值行），零依赖解析。
 */
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { basename, dirname, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { emitProgress, emitLog, emitArtifact } from '../../_lib/coral-progress.mjs';

const stdin = await new Promise(resolve => {
  let data = '';
  process.stdin.on('data', c => (data += c));
  process.stdin.on('end', () => resolve(data));
});
const payload = JSON.parse(stdin || '{}');
const input = payload.input ?? payload;
const csvPath = String(input.path || '');
if (!csvPath) {
  console.log(JSON.stringify({ ok: false, error: '缺少 path（CSV 文件路径，相对工作区）' }));
  process.exit(0);
}

/**
 * 文本编码识别（与内置工具 fs_read 同一套规则）：BOM → UTF-8 严格解码 → GB18030 / Big5（按中文字符占比确认）
 * → 都不行才按 UTF-8 替换并数出解不出的字节数。Excel 在中文 Windows 上导出的 CSV 多半是 GBK，
 * 以前一律按 UTF-8 读，画像里的列名和示例值全是乱码。返回 { text, encoding, bad }。
 */
function decodeText(buf) {
  const strict = label => { try { return new TextDecoder(label, { fatal: true }).decode(buf); } catch { return null; } };
  if (buf.length >= 4 && ((buf[0] === 0xff && buf[1] === 0xfe && buf[2] === 0 && buf[3] === 0) || (buf[0] === 0 && buf[1] === 0 && buf[2] === 0xfe && buf[3] === 0xff))) {
    const text = strict(buf[0] === 0xff ? 'utf-32le' : 'utf-32be');
    if (text !== null) return { text, encoding: 'utf-32 (BOM)', bad: 0 };
  }
  if (buf.length >= 2 && ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff))) {
    const text = strict(buf[0] === 0xff ? 'utf-16le' : 'utf-16be');
    if (text !== null) return { text, encoding: 'utf-16 (BOM)', bad: 0 };
  }
  const utf8 = strict('utf-8');
  const bom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
  if (utf8 !== null) return { text: utf8, encoding: bom ? 'utf-8 (BOM)' : 'utf-8', bad: 0 };
  for (const enc of ['gb18030', 'big5']) {
    const text = strict(enc);
    if (text === null) continue;
    let nonAscii = 0, cjk = 0;
    for (const ch of text) {
      const c = ch.codePointAt(0);
      if (c > 127) {
        nonAscii += 1;
        if ((c >= 0x3000 && c <= 0x9fff) || (c >= 0xff00 && c <= 0xffef)) cjk += 1;
      }
    }
    if (nonAscii === 0 || cjk / nonAscii >= 0.3) return { text, encoding: enc, bad: 0 };
  }
  const text = new TextDecoder('utf-8').decode(buf);
  return { text, encoding: 'utf-8', bad: (text.match(/\uFFFD/g) || []).length };
}

emitProgress('read', '读取 CSV', { percent: 10 });
const base = process.env.CORAL_OUTPUT_DIR || join(dirname(fileURLToPath(import.meta.url)), '..', 'output');
const abs = /^[a-zA-Z]:[\\/]/.test(csvPath) || csvPath.startsWith('/') ? csvPath : join(base, csvPath);
let raw, encoding, undecodable;
try {
  ({ text: raw, encoding, bad: undecodable } = decodeText(readFileSync(abs)));
} catch (err) {
  emitLog(`读取失败: ${err?.message ?? err}`, 'error');
  console.log(JSON.stringify({ ok: false, error: `读取失败: ${abs}` }));
  process.exit(0);
}

emitProgress('parse', '解析行列', { percent: 40 });
// 轻量 CSV 解析（处理引号转义）
function parseCsv(text) {
  const rows = [];
  let row = [], field = '', inQ = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQ) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') inQ = false;
      else field += c;
    } else if (c === '"') inQ = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.some(f => f !== '')) rows.push(row);
      row = [];
    } else field += c;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows;
}
const rows = parseCsv(raw);
if (rows.length < 2) {
  console.log(JSON.stringify({ ok: false, error: `CSV 行数不足（${rows.length}）` }));
  process.exit(0);
}
const header = rows[0];
const dataRows = rows.slice(1);

emitProgress('stats', '统计画像', { percent: 75 });
const columns = header.map((name, col) => {
  const values = dataRows.map(r => (r[col] ?? '').trim());
  const nonEmpty = values.filter(v => v !== '');
  const missing = values.length - nonEmpty.length;
  const numerics = nonEmpty.map(Number).filter(Number.isFinite);
  const isNumeric = numerics.length >= nonEmpty.length * 0.8 && nonEmpty.length > 0;
  const uniq = new Set(nonEmpty);
  // 终审 P3：for 归约 — Math.min(...大数组) 超 6.5 万实参直接 RangeError
  let stats = null;
  if (isNumeric) {
    let min = Infinity, max = -Infinity, sum = 0;
    for (const v of numerics) { if (v < min) min = v; if (v > max) max = v; sum += v; }
    stats = { min, max, avg: Number((sum / numerics.length).toFixed(2)) };
  }
  return { name, missing, unique: uniq.size, type: isNumeric ? 'number' : 'string', stats,
    topValues: [...uniq].slice(0, 3) };
});

emitProgress('write', '生成报告', { percent: 95 });
mkdirSync(base, { recursive: true });
const stem = basename(csvPath, extname(csvPath)).replace(/[^\p{L}\p{N}._-]+/gu, '_').slice(0, 48) || 'csv';
const name = `${stem}_画像_${randomUUID().slice(0, 8)}.md`;
const outPath = join(base, name);
const cell = s => s.replaceAll('\\', '\\\\').replaceAll('|', '\\|').replace(/[\r\n]+/g, ' ');
writeFileSync(outPath, [
  `# CSV 画像：${cell(basename(csvPath))}`,
  '',
  `- 数据行: ${dataRows.length} | 列数: ${header.length} | 编码: ${encoding}${undecodable ? `（有 ${undecodable} 个字节解不出来，列名和示例值可能有乱码）` : ''}`,
  '',
  '| 列 | 类型 | 缺失 | 唯一值 | 数值范围/示例值 |',
  '|---|---|---|---|---|',
  ...columns.map(c => `| ${cell(c.name)} | ${c.type} | ${c.missing} | ${c.unique} | ${c.stats ? `${c.stats.min} ~ ${c.stats.max}（均 ${c.stats.avg}）` : cell(c.topValues.join(' / '))} |`),
].join('\n'), { encoding: 'utf-8', flag: 'wx' });
emitArtifact(name, outPath, 'markdown', { preview: `${dataRows.length} 行 × ${header.length} 列` });
emitProgress('done', '完成', { percent: 100 });

console.log(JSON.stringify({ ok: true, md_path: outPath, rows: dataRows.length, columns: header.length, encoding, ...(undecodable ? { undecodableBytes: undecodable } : {}), columnStats: columns }, null, 2));
