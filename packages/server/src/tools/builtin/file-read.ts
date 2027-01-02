import { existsSync, statSync, openSync, readSync, closeSync, readFileSync } from 'fs';
import type { Tool, ToolResult } from '../types.js';
import { toolOk, toolError, type ToolContext, type ToolImage } from '../types.js';
import { resolveWorkspacePath } from '../workspace-path.js';
import { platformConfig } from '../../services/config.js';
import { composeOfficeText, runOfficeHelper } from './office-helper.js';
import { MAX_IMAGES_PER_RESULT } from '../../providers/types.js';

/**
 * file_read — 读资料的统一入口（R-01）。按扩展名加文件魔数分派到 skills/_lib/office_text.py：
 *   docx → Markdown（标题 / 列表 / 表格 / 加粗）    xlsx → 每个 sheet 一张表    pptx → 每页一节
 *   zip  → 列目录，或读一个成员（成员是 Word / Excel / PPT / PDF 时直接解析；也认 "包.zip/成员" 这种写法）
 *   pdf  → 文字层按页提取（随仓库带的 pypdf，本机装了 PyMuPDF 则优先用它；扫描件、加密的如实说明）
 *   文本 → 编码识别（BOM / UTF-8 / GB18030）；图片 → 只报尺寸
 * 量过真实使用（2027-01-01，489 个任务）：模型拿 docx_read 去读 xlsx / pdf / zip 共 31 次全部扑空，
 * fs_read 靠"前 8KB 有没有 NUL"判二进制漏掉了未压缩的 PDF。这个工具把类型判断收到一处。
 */

const MAX_FILE_BYTES = 50 * 1024 * 1024;
/** 每次最多给多少行 / 列（模型用参数调时也不能超过这里） */
export const FILE_READ_LIMITS = { maxRows: 20000, maxCols: 1024 } as const;

const KIND_LABEL: Record<string, string> = {
  docx: 'Word 文档', xlsx: 'Excel 工作簿', pptx: 'PowerPoint 演示', zip: '压缩包', pdf: 'PDF', image: '图片',
  ole: '老版 Office 文件', text: '文本', binary: '二进制文件',
};

/** "包.zip/里面的成员"：模型很自然会这么写一个路径。返回 [压缩包路径, 成员名]；不是这种写法返回 null */
export function splitArchivePath(relPath: string): [string, string] | null {
  const m = /^(.+?\.(?:zip|xlsx|xlsm|docx|pptx))[\\/](.+)$/.exec(relPath.trim());
  return m ? [m[1], m[2]] : null;
}

/** 行列上限的参数：没给 / 不是数 → 用默认；给了就夹在 1～max 之间 */
export function intOption(raw: unknown, fallback: number, max: number): number {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(1, Math.floor(n)));
}

/** 附给模型的图片上限：再大的端点多半也不收，先压缩再说 */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const IMAGE_MAGIC: Array<[Buffer, string]> = [
  [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), 'image/png'],
  [Buffer.from([0xff, 0xd8, 0xff]), 'image/jpeg'],
  [Buffer.from('GIF8', 'latin1'), 'image/gif'],
  [Buffer.from('BM', 'latin1'), 'image/bmp'],
];
/** 按文件头认图片格式（不认扩展名）；不支持的格式返回 null */
export function imageMime(head: Buffer): string | null {
  if (head.length >= 12 && head.toString('latin1', 0, 4) === 'RIFF' && head.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  for (const [magic, mime] of IMAGE_MAGIC) if (head.subarray(0, magic.length).equals(magic)) return mime;
  return null;
}
const extOf = (p: string) => (p.toLowerCase().match(/\.[a-z0-9]+$/) ?? [''])[0].slice(1);

/**
 * 读到图片就把图片本身附给模型（常见格式、5 MB 以内）；这个任务里端点拒绝过图片、格式不支持或太大，都不附，并把原因说清楚。
 * notes 里的通用说明（"看不到图片内容"那句）由这里改写成实际情况。
 */
function attachImage(absPath: string, size: number, ext: string, ctx: ToolContext, notes: string[]): ToolImage[] | undefined {
  const dims = notes.find(n => String(n).startsWith('图片 '));
  notes.length = 0;
  if (dims) notes.push(dims);
  if (ctx.modelSupportsImages === false) {
    notes.push('这个任务里模型端点拒绝过图片（模型可能不支持看图），这次没有附图。需要其中的内容请提供文字版。');
    return undefined;
  }
  const fd = openSync(absPath, 'r');
  const head = Buffer.alloc(16);
  try { readSync(fd, head, 0, 16, 0); } finally { closeSync(fd); }
  const mime = imageMime(head);
  if (!mime) {
    notes.push(`这种图片格式（${ext || '未知'}）没有附给模型：只支持 PNG / JPEG / GIF / WebP / BMP。`);
    return undefined;
  }
  if (size > MAX_IMAGE_BYTES) {
    notes.push(`图片有 ${(size / 1048576).toFixed(1)} MB，超过 5 MB，没有附给模型。`);
    return undefined;
  }
  notes.push(`已把图片本身附给模型（${mime}）。`);
  return [{ name: absPath.split(/[\\/]/).pop() || 'image', mimeType: mime, dataBase64: readFileSync(absPath).toString('base64') }];
}

export const fileReadTool: Tool = {
  name: 'file_read',
  description:
    'Read a document in the bound workspace and get its content as Markdown. Handles Word (.docx), Excel (.xlsx / .xlsm: ' +
    'one table per sheet, hidden sheets included), PowerPoint (.pptx: one section per slide with notes), zip archives ' +
    '(list entries, or read one member with `entry` — a member that is itself Word / Excel / PowerPoint / PDF is parsed in place; ' +
    '"archive.zip/member.xlsx" also works, and one level deeper is allowed: "archive.zip/members.xlsx/xl/styles.xml" shows a raw part ' +
    'of a zipped Office file, "archive.zip/inner.zip/a.txt" a member of a zipped archive; with `path` set to the member, `entry` means the part inside it), ' +
    'PDF (text layer per page when a PDF library is installed; encrypted PDFs take `password`; ' +
    'scanned pages are reported as having no text), legacy .doc / .xls / .ppt (converted with office software when one is installed, ' +
    'reported otherwise), and plain text / CSV / Markdown with encoding detection (BOM, UTF-8, GB18030). ' +
    'Images are not parsed: the result reports pixel size. Options: sheet (sheet name or 1-based index), entry (zip member, or a raw part ' +
    'of an Office file such as xl/styles.xml), pages (PDF page range like "1-5"), password, maxRows / startRow (rows per table and the ' +
    'first row to show; header is row 1), maxCols. Use fs_read only for source-code files.',
  inputSchema: {
    type: 'object',
    required: ['path'],
    properties: {
      path: { type: 'string', description: 'Relative path of the file within the workspace ("archive.zip/member" for a zip member)' },
      sheet: { type: 'string', description: 'xlsx only: sheet name or 1-based index (default: all sheets)' },
      entry: { type: 'string', description: 'zip member to read, or a raw part of an Office file (default: list zip entries)' },
      pages: { type: 'string', description: 'pdf only: page range such as "1-5" or "3-" (default: first 50 pages)' },
      password: { type: 'string', description: 'pdf only: password for an encrypted PDF, if the user gave one' },
      maxRows: { type: 'number', description: `rows shown per table, max ${FILE_READ_LIMITS.maxRows} (default from settings)` },
      startRow: { type: 'number', description: 'first row to show, 1-based (header is row 1); use it to page through a big table' },
      maxCols: { type: 'number', description: `columns shown per table, max ${FILE_READ_LIMITS.maxCols} (default from settings)` },
    },
  },
  source: 'builtin',
  permission: 'auto',
  effects: { idempotent: true },
  isConcurrencySafe: true,
  maxResultSizeChars: 24_000,

  async invoke(input: any, ctx): Promise<ToolResult> {
    const relPath = String(input?.path ?? input?.file ?? '');
    const requested = relPath.trim();
    // "包.zip/成员"：拆成压缩包 + entry。成员后面还能再接一层（包.zip/表.xlsx/xl/styles.xml），或用 entry 指成员里的部件
    let target = requested;
    const archive = splitArchivePath(requested);
    if (archive) {
      const outer = resolveWorkspacePath(ctx.workspaceDir, archive[0]);
      if (outer.ok && existsSync(outer.absPath) && statSync(outer.absPath).isFile()) {
        target = archive[0];
        const given = input?.entry === undefined || input?.entry === null || String(input.entry) === '' ? '' : String(input.entry).trim().replace(/^[\\/]+/, '');
        input = { ...input, entry: given ? `${archive[1]}/${given}` : archive[1] };
      }
    }
    const r = resolveWorkspacePath(ctx.workspaceDir, target);
    if (!r.ok) return toolError(r.code, r.message);
    let size: number;
    try {
      size = statSync(r.absPath).size;
    } catch {
      return toolError('FILE_NOT_FOUND', `文件不存在: ${requested}`);
    }
    if (size > MAX_FILE_BYTES) {
      return toolError('FILE_TOO_LARGE', `${target} 有 ${(size / 1024 / 1024).toFixed(1)} MB，超过 50MB 上限，不读`);
    }
    const options: Record<string, unknown> = {};
    const str = (v: unknown) => (v === undefined || v === null || String(v) === '' ? undefined : String(v));
    if (str(input?.sheet) !== undefined) options.sheet = str(input?.sheet);
    if (str(input?.entry) !== undefined) options.entry = str(input?.entry);
    if (str(input?.pages) !== undefined) options.pages = str(input?.pages);
    if (str(input?.password) !== undefined) options.password = str(input?.password);
    options.maxRows = intOption(input?.maxRows, platformConfig.fileReadMaxRows, FILE_READ_LIMITS.maxRows);
    options.maxCols = intOption(input?.maxCols, platformConfig.fileReadMaxCols, FILE_READ_LIMITS.maxCols);
    options.startRow = intOption(input?.startRow, 1, 1_000_000);
    // 扫描件里没有文字层的页按图片附过去（助手那边只有装了 PyMuPDF 才会渲染）；这个任务里端点拒绝过图片就不渲染
    options.render = ctx.modelSupportsImages !== false;

    const res = runOfficeHelper({ mode: 'read', path: r.absPath, options });
    if (!res.ok) return toolError(res.code, res.message, res.retryable);
    const data = res.data as any;
    const kind = String(data.kind ?? 'binary');
    const meta = data.meta ?? {};
    const notes: string[] = Array.isArray(data.notes) ? data.notes.filter(Boolean) : [];
    // 图片：模型配置开了"支持图片"时把图片本身附给模型（放在 images 里，不进上下文文本）；扫描页由助手渲染好了带回来
    let images: ToolImage[] | undefined;
    if (kind === 'image') {
      images = attachImage(r.absPath, size, extOf(target), ctx, notes);
    } else if (Array.isArray(data.images) && data.images.length) {
      images = ctx.modelSupportsImages === false ? undefined : data.images.slice(0, MAX_IMAGES_PER_RESULT);
      if (images) notes.push(`已把 ${images.length} 页按图片附给模型（这些页没有文字层）。`);
    }
    // 给模型看的正文按改写后的说明来（图片那几句已经换成实际情况）
    (data as any).notes = notes;
    const text = composeOfficeText(data);
    const result = toolOk({
      path: requested,
      kind,
      size,
      text,
      meta,
      notes,
      ...(images ? { attached: true } : {}),
    }, `读取 ${KIND_LABEL[kind] ?? kind} ${requested}（${(size / 1024).toFixed(1)} KB${text ? '' : '，内容未解析'}${notes.length ? '；' + notes.join('；') : ''}）${images ? '；已附图片' : ''}`);
    return images ? { ...result, images } : result;
  },
};
