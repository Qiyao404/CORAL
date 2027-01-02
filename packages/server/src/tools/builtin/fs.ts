import { readdirSync, readFileSync, writeFileSync, statSync, mkdirSync } from 'fs';
import { join, relative, dirname, extname } from 'path';
import type { Tool, ToolResult } from '../types.js';
import { toolOk, toolError } from '../types.js';
import { runOfficeHelper } from './office-helper.js';
import { resolveWorkspacePath } from '../workspace-path.js';
import { unifiedDiff } from '../diff.js';

/**
 * M1-2：内置 fs 工具组 — Agentic Workspace 的手（D11/D12）。
 *
 *  · fs_list / fs_read：只读 → permission: auto
 *  · fs_write / fs_edit：落盘改动 → permission: approval（diff 审批 UI 在 M1-10 接管）
 *  · 全部路径经 resolveWorkspacePath 三层守卫（穿越/软链接/未绑定）
 *  · 写改产出 unified diff（返回给模型与审批卡片）
 */

const MAX_READ_BYTES = 256 * 1024;
const MAX_LIST_ENTRIES = 500;

/**
 * 二进制类型的识别：先看文件魔数，再看前 8KB 有没有 NUL，最后才看扩展名。
 * 以前只看 NUL：未压缩的 PDF（reportlab 生成的那种）前 8KB 没有 NUL，被当成文本读出一堆 PDF 语法。
 * 扩展名只在内容也像二进制时才用来细分类型——纯文本改了扩展名的假 .docx / .pdf 仍然按文本读。
 */
const BINARY_EXT_KIND: Record<string, string> = {
  '.docx': 'docx', '.docm': 'docx', '.dotx': 'docx', '.doc': 'ole',
  '.xlsx': 'xlsx', '.xlsm': 'xlsx', '.xltx': 'xlsx', '.xlsb': 'xlsx', '.xls': 'ole',
  '.pptx': 'pptx', '.pptm': 'pptx', '.potx': 'pptx', '.ppt': 'ole',
  '.pdf': 'pdf', '.zip': 'zip', '.7z': 'zip', '.rar': 'zip', '.tar': 'zip', '.gz': 'zip',
  '.png': 'image', '.jpg': 'image', '.jpeg': 'image', '.gif': 'image', '.bmp': 'image', '.webp': 'image', '.tif': 'image', '.tiff': 'image', '.ico': 'image',
  '.exe': 'binary', '.dll': 'binary', '.so': 'binary', '.dylib': 'binary', '.bin': 'binary', '.dat': 'binary', '.db': 'binary',
  '.sqlite': 'binary', '.sqlite3': 'binary', '.woff': 'binary', '.woff2': 'binary', '.ttf': 'binary', '.otf': 'binary',
  '.mp3': 'binary', '.wav': 'binary', '.mp4': 'binary', '.mov': 'binary', '.avi': 'binary', '.mkv': 'binary', '.class': 'binary', '.jar': 'binary',
};

/** 这些扩展名是二进制文档格式：fs_write 往里写文本得到的是打不开的假文件（真实库里出现过 .pdf / .xlsx / .docx） */
const WRITE_BLOCKED_EXTS = new Set([
  '.docx', '.docm', '.dotx', '.doc', '.xlsx', '.xlsm', '.xltx', '.xlsb', '.xls', '.pptx', '.pptm', '.potx', '.ppt',
  '.pdf', '.zip', '.7z', '.rar', '.tar', '.gz', '.png', '.jpg', '.jpeg', '.gif', '.bmp', '.webp',
]);

function writeBlockedMessage(ext: string): string {
  const label = KIND_LABEL[BINARY_EXT_KIND[ext] ?? 'binary'] ?? '二进制文件';
  if (ext === '.docx') return `fs_write 只能写 UTF-8 文本，写不出 ${label}（写进去的会是一个改了扩展名的文本文件，打不开）。生成 Word 文档请用 docx_write（输入 Markdown）`;
  if (ext === '.xlsx' || ext === '.xlsm') return `fs_write 只能写 UTF-8 文本，写不出 ${label}（写进去的会是一个改了扩展名的文本文件，打不开）。生成 Excel 请用 xlsx_write（输入 Markdown 表格或 JSON）；只要纯文本表格就写 CSV（给 Excel 用户用 csv_write，给程序读用 fs_write，扩展名 .csv）`;
  if (ext === '.doc' || ext === '.xls' || ext === '.ppt') return `fs_write 只能写 UTF-8 文本，写不出 ${label}（${ext} 这类老格式；写进去的会是一个改了扩展名的文本文件，打不开）。请生成新格式：Word 用 docx_write，Excel 用 xlsx_write`;
  if (ext === '.pdf') return `fs_write 只能写 UTF-8 文本，写不出 ${label}（写进去的会是一个改了扩展名的文本文件，打不开）。生成 PDF 请用 pdf_write（输入 Markdown）`;
  if (ext === '.pptx' || ext === '.pptm') return `fs_write 只能写 UTF-8 文本，写不出 ${label}（写进去的会是一个改了扩展名的文本文件，打不开）。生成 PowerPoint 请用 pptx_write（输入 Markdown 大纲：# 是封面，## 每页标题）`;
  return `fs_write 只能写 UTF-8 文本，写不出 ${label}（写进去的会是一个改了扩展名的文本文件，打不开）`;
}

const KIND_LABEL: Record<string, string> = {
  docx: 'Word 文档', xlsx: 'Excel 工作簿', pptx: 'PowerPoint 演示', zip: '压缩包', pdf: 'PDF', image: '图片',
  ole: '老版 Office 文档', binary: '二进制文件',
};

/** 返回 null 表示按文本读；否则是 binaryKind（docx / xlsx / pptx / zip / pdf / image / ole / binary） */
export function binaryKind(buf: Buffer, ext: string): string | null {
  const head = buf.subarray(0, 8192);
  if (head.length >= 4 && head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x03 && head[3] === 0x04) {
    const byExt = BINARY_EXT_KIND[ext];
    return byExt === 'docx' || byExt === 'xlsx' || byExt === 'pptx' ? byExt : 'zip';
  }
  if (head.length >= 4 && head[0] === 0x25 && head[1] === 0x50 && head[2] === 0x44 && head[3] === 0x46) return 'pdf';
  if (head.length >= 4 && head[0] === 0xd0 && head[1] === 0xcf && head[2] === 0x11 && head[3] === 0xe0) return 'ole';
  const isPng = head.length >= 8 && head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47;
  const isJpeg = head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff;
  const isGif = head.length >= 4 && head[0] === 0x47 && head[1] === 0x49 && head[2] === 0x46;
  const isBmp = head.length >= 2 && head[0] === 0x42 && head[1] === 0x4d;
  if (isPng || isJpeg || isGif || isBmp) return 'image';
  // UTF-16 / UTF-32 带 BOM 的文本：ASCII 字符后面跟 NUL，不能按 NUL 判成二进制
  const utf32Bom = head.length >= 4 && ((head[0] === 0xff && head[1] === 0xfe && head[2] === 0 && head[3] === 0) || (head[0] === 0 && head[1] === 0 && head[2] === 0xfe && head[3] === 0xff));
  const utf16Bom = head.length >= 2 && ((head[0] === 0xff && head[1] === 0xfe) || (head[0] === 0xfe && head[1] === 0xff));
  if (utf32Bom || utf16Bom) return null;
  if (head.includes(0)) return BINARY_EXT_KIND[ext] ?? 'binary';
  return null;
}

function binaryNote(kind: string): string {
  const label = KIND_LABEL[kind] ?? '二进制文件';
  if (kind === 'docx') return `${label}，内容未回传。读 Word 请用 docx_read 或 file_read`;
  if (kind === 'xlsx' || kind === 'pptx' || kind === 'zip') return `${label}，内容未回传。请用 file_read 读取`;
  if (kind === 'image') return `${label}，内容未回传（平台看不到图片内容，也没有 OCR）。file_read 可以报告图片尺寸`;
  if (kind === 'ole') return `${label}，内容未回传。请用 file_read 读取（本机找得到办公软件时会自动转成新格式再读，找不到会说明）`;
  return `${label}，内容未回传。file_read 可以报告它的基本信息`;
}

/**
 * 文本解码：BOM → UTF-8 → GB18030（按中文字符占比确认）→ 兜底替换并报告解不出的字节数。
 * 以前一律 toString('utf-8')：GBK 保存的中文 CSV 读出来是乱码，带 BOM 的首列名前多一个看不见的字符。
 */
export function decodeText(buf: Buffer): { text: string; encoding: string; bad: number } {
  const tryDecode = (label: string, fatal: boolean) => {
    try {
      return { text: new TextDecoder(label, { fatal }).decode(buf), encoding: label, bad: 0 };
    } catch {
      return null;
    }
  };
  if (buf.length >= 4 && ((buf[0] === 0xff && buf[1] === 0xfe && buf[2] === 0 && buf[3] === 0) || (buf[0] === 0 && buf[1] === 0 && buf[2] === 0xfe && buf[3] === 0xff))) {
    return tryDecode(buf[0] === 0xff ? 'utf-32le' : 'utf-32be', true) ?? tryDecode('utf-8', false)!;
  }
  if (buf.length >= 2 && ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff))) {
    const r = tryDecode(buf[0] === 0xff ? 'utf-16le' : 'utf-16be', true);
    if (r) return { ...r, encoding: 'utf-16 (BOM)' };
  }
  const utf8 = tryDecode('utf-8', true);
  if (utf8) return { ...utf8, encoding: buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf ? 'utf-8 (BOM)' : 'utf-8' };
  for (const enc of ['gb18030', 'big5']) {
    const r = tryDecode(enc, true);
    if (r && cjkRatio(r.text) >= 0.3) return r;
  }
  const fallback = tryDecode('utf-8', false)!;
  return { ...fallback, bad: (fallback.text.match(/\uFFFD/g) ?? []).length };
}

function cjkRatio(text: string): number {
  let nonAscii = 0;
  let cjk = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0)!;
    if (code > 127) {
      nonAscii += 1;
      if ((code >= 0x3000 && code <= 0x9fff) || (code >= 0xff00 && code <= 0xffef)) cjk += 1;
    }
  }
  return nonAscii === 0 ? 1 : cjk / nonAscii;
}

export const fsListTool: Tool = {
  name: 'fs_list',
  description:
    'List files and directories under a path in the bound workspace (relative path, default "."). ' +
    'Non-recursive by default; recursive=true walks subdirectories (bounded).',
  inputSchema: {
    type: 'object',
    required: [],
    properties: {
      path: { type: 'string', description: 'Relative path within workspace (default ".")' },
      recursive: { type: 'boolean', description: 'Walk subdirectories (default false)' },
    },
  },
  source: 'builtin',
  permission: 'auto',
  effects: { idempotent: true },
  isConcurrencySafe: true,

  async invoke(input: any, ctx): Promise<ToolResult> {
    const r = resolveWorkspacePath(ctx.workspaceDir, String(input?.path ?? '.'));
        if (!r.ok) return toolError(r.code, r.message);
    if (!existsDir(r.absPath)) return toolError('NOT_A_DIRECTORY', `不是目录: ${input?.path ?? '.'}`);

    const entries: Array<{ path: string; type: 'file' | 'dir'; size?: number; modifiedAt?: string }> = [];
    const walk = (dir: string, recursive: boolean) => {
      for (const name of readdirSync(dir)) {
        if (entries.length >= MAX_LIST_ENTRIES) return;
        const abs = join(dir, name);
        const rel = relative(r.absPath, abs).replace(/\\/g, '/');
        const st = safeStat(abs);
        if (!st) continue;
        if (st.isDirectory()) {
          entries.push({ path: rel, type: 'dir' });
          if (recursive) walk(abs, true);
        } else {
          entries.push({ path: rel, type: 'file', size: st.size, modifiedAt: st.mtime.toISOString() });
        }
      }
    };
    walk(r.absPath, Boolean(input?.recursive));

    return toolOk({
      path: String(input?.path ?? '.'),
      entries,
      truncated: entries.length >= MAX_LIST_ENTRIES,
    }, `列出 ${String(input?.path ?? '.')}：${entries.filter(e => e.type === 'dir').length} 个目录 / ${entries.filter(e => e.type === 'file').length} 个文件${entries.length >= MAX_LIST_ENTRIES ? '（已截断）' : ''}`);
  },
};

export const fsReadTool: Tool = {
  name: 'fs_read',
  description:
    'Read a text / source-code file from the bound workspace (relative path) as UTF-8 (GBK / UTF-16 text is detected and converted). ' +
    'Large files are truncated to 256KB. Office documents, PDFs, archives and images are not returned here: use file_read for those.',
  inputSchema: {
    type: 'object',
    required: ['path'],
    properties: {
      path: { type: 'string', description: 'Relative file path within workspace' },
    },
  },
  source: 'builtin',
  permission: 'auto',
  effects: { idempotent: true },
  isConcurrencySafe: true,
  maxResultSizeChars: 200_000,

  async invoke(input: any, ctx): Promise<ToolResult> {
    // 健壮性：模型偶用 file 误作键名 — 接受别名
    const relPath = String(input?.path ?? input?.file ?? '');
    const r = resolveWorkspacePath(ctx.workspaceDir, relPath);
    if (!r.ok) return toolError(r.code, r.message);
    if (!existsFile(r.absPath)) return toolError('FILE_NOT_FOUND', `文件不存在: ${relPath}`);

    const buf = readFileSync(r.absPath);
    const kind = binaryKind(buf, extname(r.absPath).toLowerCase());
    if (kind) {
      return toolOk({
        path: relPath,
        binary: true,
        binaryKind: kind,
        size: buf.length,
        note: binaryNote(kind),
      });
    }

    const decoded = decodeText(buf);
    const text = decoded.text;
    const truncated = text.length > MAX_READ_BYTES;
    const note = extname(r.absPath).toLowerCase() !== '' && BINARY_EXT_KIND[extname(r.absPath).toLowerCase()]
      ? `扩展名是 ${extname(r.absPath)}，但内容是文本（多半是改了扩展名），按文本读出`
      : undefined;
    return toolOk({
      path: relPath,
      content: truncated ? text.slice(0, MAX_READ_BYTES) : text,
      size: buf.length,
      encoding: decoded.encoding,
      ...(decoded.bad > 0 ? { undecodableBytes: decoded.bad } : {}),
      ...(note ? { note } : {}),
      truncated,
    }, `读取 ${relPath}（${(buf.length / 1024).toFixed(1)} KB${decoded.encoding !== 'utf-8' ? `，编码 ${decoded.encoding}` : ''}${truncated ? '，超出部分截断' : ''}）`);
  },
};

export const fsWriteTool: Tool = {
  name: 'fs_write',
  description:
    'Create or overwrite a UTF-8 text file in the bound workspace (relative path). ' +
    'Overwriting an existing file returns a unified diff of the change. ' +
    'Optional encoding (utf-8 | utf-8-sig | gb18030) and newline (lf | crlf) for files meant for Notepad, Excel or legacy systems; defaults are utf-8 without BOM and lf.',
  inputSchema: {
    type: 'object',
    required: ['path', 'content'],
    properties: {
      path: { type: 'string', description: 'Relative file path within workspace' },
      content: { type: 'string', description: 'Full file content to write' },
      encoding: { type: 'string', enum: ['utf-8', 'utf-8-sig', 'gb18030'], description: 'Text encoding. utf-8-sig adds a BOM so Notepad / Excel recognise the text; gb18030 is for legacy Chinese systems. Default utf-8.' },
      newline: { type: 'string', enum: ['lf', 'crlf'], description: 'Line endings. crlf for Windows tools. Default lf.' },
    },
  },
  source: 'builtin',
  permission: 'approval',
  effects: { writesFilesystem: true, idempotent: true }, // 同样的输入重写得到同样的内容：结果未知时可以直接重做（B5）

  async invoke(input: any, ctx): Promise<ToolResult> {
    if (typeof input?.content !== 'string') {
      return toolError('BAD_INPUT', 'content 必须为字符串');
    }
    const outPath = String(input?.path ?? '');
    const outExt = extname(outPath).toLowerCase();
    if (WRITE_BLOCKED_EXTS.has(outExt)) {
      return toolError('BAD_INPUT', writeBlockedMessage(outExt));
    }
    const r = resolveWorkspacePath(ctx.workspaceDir, outPath);
    if (!r.ok) return toolError(r.code, r.message);

    const existed = existsFile(r.absPath);
    const before = existed ? readFileSync(r.absPath, 'utf-8') : '';
    // 自动创建父目录（模型给出的路径常含新子目录）
    const parent = dirname(r.absPath);
    if (!existsDir(parent)) mkdirSync(parent, { recursive: true });
    // 编码与换行选项：给了非默认值就走助手（标准库的编码支持最全，gb18030 这边写不了）；默认照旧直接写
    const encoding = input?.encoding === undefined || input?.encoding === null || input?.encoding === '' ? 'utf-8' : String(input.encoding);
    const newline = input?.newline === undefined || input?.newline === null || input?.newline === '' ? 'lf' : String(input.newline);
    if (encoding !== 'utf-8' || newline !== 'lf') {
      if (!['utf-8', 'utf-8-sig', 'gb18030'].includes(encoding)) return toolError('BAD_INPUT', `encoding 只认 utf-8 / utf-8-sig / gb18030（收到 ${encoding}）`);
      if (!['lf', 'crlf'].includes(newline)) return toolError('BAD_INPUT', `newline 只认 lf / crlf（收到 ${newline}）`);
      const res = runOfficeHelper({ mode: 'write_text', path: r.absPath, content: input.content, encoding, newline });
      if (!res.ok) return toolError(res.code, res.message, res.retryable);
    } else {
    writeFileSync(r.absPath, input.content, 'utf-8');
    }

    // 产物事件：UI 在回复底部展示"本次生成了什么文件"（可点击预览）
    ctx.emit({
      type: 'artifact',
      payload: { name: String(input?.path).split(/[\\/]/).pop(), rel: String(input?.path), path: r.absPath, type: 'file', action: existed ? 'modify' : 'create' },
    });

    const diff = existed ? unifiedDiff(before, input.content, String(input.path)) : '';
    return toolOk({
      path: String(input?.path),
      bytes: Buffer.byteLength(input.content, 'utf-8'),
      created: !existed,
      diff,
    }, `${existed ? '修改' : '新建'} ${String(input?.path)}（${(Buffer.byteLength(input.content, 'utf-8') / 1024).toFixed(1)} KB）`);
  },
};

export const fsEditTool: Tool = {
  name: 'fs_edit',
  description:
    'Edit a UTF-8 text file in the bound workspace by replacing an exact text snippet. ' +
    'old_text must appear exactly once unless replace_all=true. Combine independent edits to this original version in additional_edits for a single review. Returns a unified diff.',
  inputSchema: {
    type: 'object',
    required: ['path', 'old_text', 'new_text'],
    properties: {
      path: { type: 'string', description: 'Relative file path within workspace' },
      old_text: { type: 'string', description: 'Exact text to find' },
      new_text: { type: 'string', description: 'Replacement text' },
      replace_all: { type: 'boolean', description: 'Replace every occurrence (default false)' },
      additional_edits: { type: 'array', items: { type: 'object', required: ['old_text', 'new_text'],
        properties: { old_text: { type: 'string' }, new_text: { type: 'string' } } } },
    },
  },
  source: 'builtin',
  permission: 'approval',
  effects: { writesFilesystem: true, idempotent: false }, // 替换过一次 old_text 就不在了：结果未知时必须先核对（B5）

  async invoke(input: any, ctx): Promise<ToolResult> {
    const r = resolveWorkspacePath(ctx.workspaceDir, String(input?.path ?? ''));
    if (!r.ok) return toolError(r.code, r.message);
    if (!existsFile(r.absPath)) return toolError('FILE_NOT_FOUND', `文件不存在: ${input?.path}`);

    // 文本替换只对文本有意义：二进制文件按 UTF-8 读再写回去会把文件弄坏
    const kind = binaryKind(readFileSync(r.absPath), extname(r.absPath).toLowerCase());
    if (kind) return toolError('BAD_INPUT', `fs_edit 只能改文本文件；这是${KIND_LABEL[kind] ?? '二进制文件'}，改它会弄坏文件。请改源文件后重新生成`);

    const before = readFileSync(r.absPath, 'utf-8');
    const edit = planTextEdits(before, input);
    if (!edit.ok || !edit.data) return edit;
    const { after, count } = edit.data;
    writeFileSync(r.absPath, after, 'utf-8');

    // 产物事件（修改也计入 — UI 的"本次产出文件"清单含改动）
    ctx.emit({
      type: 'artifact',
      payload: { name: String(input?.path).split(/[\\/]/).pop(), rel: String(input?.path), path: r.absPath, type: 'file', action: 'modify' },
    });

    return toolOk({
      path: String(input?.path),
      replacements: count,
      diff: unifiedDiff(before, after, String(input.path)),
    }, `编辑 ${String(input?.path)}：替换 ${count} 处`);
  },
};

/** 预览和写入共用。所有位置均以原文为准，重叠或依赖上次修改的片段必须分开确认。 */
export function planTextEdits(before: string, input: any): ToolResult<{ after: string; count: number }> {
  const extra = input?.additional_edits ?? [];
  if (!Array.isArray(extra)) return toolError('BAD_INPUT', 'additional_edits 必须是数组');
  const changes: Array<{ start: number; end: number; text: string }> = [];
  for (const edit of [input, ...extra]) {
    const old = edit?.old_text;
    if (typeof old !== 'string' || !old || typeof edit.new_text !== 'string') return toolError('BAD_INPUT', '替换须提供非空 old_text 和字符串 new_text');
    const first = before.indexOf(old);
    if (first < 0) return toolError('MATCH_NOT_FOUND', 'old_text 在文件中未找到（须完全一致，含缩进与换行）');
    if (edit === input && edit.replace_all) {
      if (extra.length) return toolError('BAD_INPUT', '批量替换和多处独立替换需分开提交');
      const parts = before.split(old);
      return toolOk({ after: parts.join(edit.new_text), count: parts.length - 1 });
    }
    if (before.indexOf(old, first + old.length) >= 0) return toolError('MATCH_AMBIGUOUS', 'old_text 不唯一，请提供更长且唯一的片段，或设 replace_all=true');
    changes.push({ start: first, end: first + old.length, text: edit.new_text });
  }
  let after = '', cursor = 0;
  for (const { start, end, text } of changes.sort((a, b) => a.start - b.start)) {
    if (start < cursor) return toolError('MATCH_AMBIGUOUS', '多处修改范围重叠，请先合并为一个片段');
    after += before.slice(cursor, start) + text;
    cursor = end;
  }
  return toolOk({ after: after + before.slice(cursor), count: changes.length });
}

function existsFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

function existsDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function safeStat(p: string) {
  try {
    return statSync(p);
  } catch {
    return null;
  }
}

export const fsTools: Tool[] = [fsListTool, fsReadTool, fsWriteTool, fsEditTool];
