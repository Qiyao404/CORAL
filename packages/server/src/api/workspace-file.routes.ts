import type { FastifyInstance } from 'fastify';
import { writeFileSync, mkdirSync, readdirSync, statSync, existsSync, readFileSync, openSync, readSync, closeSync, fstatSync, createReadStream } from 'fs';
import { join } from 'path';
import { attachmentDisposition } from './download.js';
import { WorkspaceService } from '../services/workspace-service.js';
import { resolveWorkspacePath } from '../tools/workspace-path.js';
import { decodeText } from '../tools/builtin/fs.js';
import { composeOfficeText, runOfficeHelper } from '../tools/builtin/office-helper.js';

/** 文本预览返回的字符上限 */
export const MAX_PREVIEW_TEXT = 200 * 1024;
/** 预览最多从磁盘读多少字节（够截出 MAX_PREVIEW_TEXT 个字符 — 中文 UTF-8 每字 3 字节，留 4 倍余量） */
const MAX_PREVIEW_READ_BYTES = 4 * MAX_PREVIEW_TEXT;
/** 这些扩展名在预览里走 Python 助手提取内容（与 file_read / docx_read 同一条通道） */
const OFFICE_PREVIEW_EXTS = new Set(['docx', 'xlsx', 'xlsm', 'pptx', 'zip']);

/**
 * 只读了一段字节时按 fs_read 同一套规则识别编码；末尾不足一个字符的几个字节（切在 GBK 双字节或 UTF-8 多字节中间）
 * 先丢掉再严格解码，不因为半截字符把整个文件误判成别的编码。
 */
function decodeHeadTolerant(head: Buffer): { text: string; encoding: string } {
  let decoded = decodeText(head);
  for (let drop = 1; decoded.bad > 0 && drop <= 4 && drop < head.length; drop++) {
    decoded = decodeText(head.subarray(0, head.length - drop));
  }
  return { text: decoded.text.replace(/\uFFFD+$/, ''), encoding: decoded.encoding };
}

/**
 * 只读文件开头的一段文本（REG-40）：不把整个文件读进内存。
 * 此前是 readFileSync 整文件 → 再截前 20 万字符：工作区里一个几 GB 的日志，点一下预览就是几 GB 的字符串。
 * 截断处若切在多字节字符中间，丢掉末尾那个残缺字符（不留下 U+FFFD）。
 * 编码识别与 fs_read 一致（BOM / UTF-8 / GB18030）：GBK 保存的 CSV 以前预览出来是乱码。
 */
export function readTextHead(absPath: string, maxBytes: number): { text: string; bytesRead: number; truncated: boolean; encoding: string } {
  const fd = openSync(absPath, 'r');
  try {
    const size = fstatSync(fd).size;
    const length = Math.min(size, Math.max(0, maxBytes));
    const buf = Buffer.allocUnsafe(length);
    const bytesRead = length > 0 ? readSync(fd, buf, 0, length, 0) : 0;
    const head = buf.subarray(0, bytesRead);
    let text: string;
    let encoding = 'utf-8';
    if (bytesRead < size) {
      // 截断读：UTF-8 文件切在多字节字符中间时，宽容解码只会留下末尾一个残缺字符——只有这种情况才当作 UTF-8
      const loose = head.toString('utf-8');
      const bad = loose.match(/\uFFFD/g);
      if (!bad || (bad.length === 1 && loose.endsWith('\uFFFD'))) {
        text = loose.replace(/\uFFFD$/, '');
      } else {
        const decoded = decodeHeadTolerant(head);
        text = decoded.text;
        encoding = decoded.encoding;
      }
    } else {
      const decoded = decodeText(head);
      text = decoded.text;
      encoding = decoded.encoding;
    }
    return { text, bytesRead, truncated: bytesRead < size, encoding };
  } finally {
    closeSync(fd);
  }
}

/**
 * 创新点②：文件上传到工作区 — 用户拖文件给 agent 处理的入口。
 * 文本/小文件（≤1MB），落盘到工作区路径，agent 随后用 fs 工具读取。
 */
const MAX_FILE_BYTES = 1024 * 1024;

/** 文本通道防护：内容若按 utf-8 读写会损坏（控制字符/NUL 密集）→ 要求 base64 */
function looksBinary(text: string): boolean {
  const sample = text.slice(0, 8000);
  let suspicious = 0;
  for (let i = 0; i < sample.length; i++) {
    const c = sample.charCodeAt(i);
    if (c === 0 || (c < 9 && c !== 0) || (c > 13 && c < 32)) suspicious++;
  }
  return suspicious / sample.length > 0.1;
}

export function registerWorkspaceFileRoutes(
  app: FastifyInstance,
  workspaceService = new WorkspaceService()
): void {
  app.post('/api/workspaces/:id/files', async (request, reply) => {
    const { id } = request.params as any;
    const ws = workspaceService.get(id);
    if (!ws) return reply.status(404).send({ error: '工作区不存在' });

    const body = (request.body || {}) as { path?: string; content?: string; encoding?: string; createOnly?: boolean };
    const relPath = String(body.path ?? '').trim();
    const content = typeof body.content === 'string' ? body.content : '';

    if (!relPath) return reply.status(400).send({ error: '缺少 path（工作区内相对路径）' });
    if (!content) return reply.status(400).send({ error: '缺少 content' });
    // encoding: 'base64' 通道 — 二进制文件（.docx/.xlsx/.png…）用 base64 保真传输
    const isB64 = body.encoding === 'base64';
    const byteLen = isB64 ? Buffer.byteLength(content, 'base64') : Buffer.byteLength(content, 'utf-8');
    if (byteLen > MAX_FILE_BYTES) {
      return reply.status(413).send({ error: `文件过大（${(byteLen / 1024).toFixed(0)}KB，上限 1MB）— 大文件请直接放入工作区目录` });
    }
    if (!isB64 && looksBinary(content)) {
      return reply.status(400).send({ error: '内容疑似二进制 — 请以 base64 编码上传（encoding: "base64"）' });
    }

    // 三层守卫（与 fs 工具同规则）
    const r = resolveWorkspacePath(ws.dir, relPath);
    if (!r.ok) return reply.status(400).send({ error: r.message });
    if (ws.permission === 'readonly') {
      return reply.status(403).send({ error: '只读工作区不允许上传文件' });
    }

    try {
      const parent = r.absPath.replace(/[/\\][^/\\]+$/, '') || r.absPath;
      mkdirSync(parent, { recursive: true });
      writeFileSync(r.absPath, content, { encoding: isB64 ? 'base64' : 'utf-8', flag: body.createOnly === true ? 'wx' : 'w' });
      return reply.status(201).send({
        written: relPath.replace(/\\/g, '/'),
        bytes: byteLen,
        binary: isB64,
      });
    } catch (err: any) {
      if (err?.code === 'EEXIST') return reply.status(409).send({ error: '文件已存在，请改名后上传，或用 @ 引用工作区中的文件' });
      return reply.status(500).send({ error: `写入失败: ${err?.message ?? err}` });
    }
  });

  // 递归列出工作区文件（@引用选择器数据源 — 覆盖子目录如 research/xx.md）
  app.get('/api/workspaces/:id/files', async (request, reply) => {
    const { id } = request.params as any;
    const ws = workspaceService.get(id);
    if (!ws) return reply.status(404).send({ error: '工作区不存在' });

    try {
      const SKIP_DIRS = new Set(['node_modules', '.git', '__pycache__', 'dist', '.trash']);
      const items: Array<{ name: string; rel: string; size: number }> = [];
      const walk = (dir: string, prefix: string, depth: number) => {
        if (depth > 4 || items.length >= 300) return;
        for (const e of readdirSync(dir, { withFileTypes: true })) {
          if (items.length >= 300) return;
          if (e.name.startsWith('.')) continue;
          const rel = prefix ? `${prefix}/${e.name}` : e.name;
          if (e.isDirectory()) {
            if (SKIP_DIRS.has(e.name)) continue;
            walk(join(dir, e.name), rel, depth + 1);
          } else if (e.isFile()) {
            let size = 0;
            try { size = statSync(join(dir, e.name)).size; } catch { /* 竞态 */ }
            items.push({ name: e.name, rel, size });
          }
        }
      };
      walk(ws.dir, '', 0);
      items.sort((a, b) => a.rel.localeCompare(b.rel));
      return { items };
    } catch (err: any) {
      return reply.status(500).send({ error: err?.message ?? '读取失败' });
    }
  });

// ── 文件预览（回复底部产物 chips 的右侧面板数据源）──────────────────────

const TEXT_EXTS = new Set(['md', 'txt', 'json', 'csv', 'js', 'ts', 'py', 'html', 'htm', 'xml', 'log', 'yml', 'yaml', 'ini', 'toml', 'sql', 'sh', 'css']);
const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp']);

function formatSize(bytes: number): string {
  return bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

const MIME: Record<string, string> = {
  pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
  gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', bmp: 'image/bmp',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  zip: 'application/zip',
};

function extOf(p: string): string {
  return p.split('.').pop()?.toLowerCase() ?? '';
}

app.get('/api/workspaces/:id/preview', async (request, reply) => {
  const { id } = request.params as any;
  const ws = workspaceService.get(id);
  if (!ws) return reply.status(404).send({ error: '工作区不存在' });
  const relPath = String((request.query as any).path ?? '');
  const r = resolveWorkspacePath(ws.dir, relPath);
  if (!r.ok) return reply.status(400).send({ error: r.message });
  if (!existsSync(r.absPath) || !statSync(r.absPath).isFile()) {
    return reply.status(404).send({ error: `文件不存在: ${relPath}` });
  }

  const ext = extOf(relPath);
  const size = statSync(r.absPath).size;

  const rawUrl = `/api/workspaces/${encodeURIComponent(id)}/raw?path=${encodeURIComponent(relPath)}`;
  const file = { name: relPath.split(/[\\/]/).pop(), size, rawUrl };
  // 文本类：直接回内容
  if (TEXT_EXTS.has(ext)) {
    const head = readTextHead(r.absPath, MAX_PREVIEW_READ_BYTES); // 只读开头，不整文件入内存
    const clipped = head.text.length > MAX_PREVIEW_TEXT;
    return {
      kind: 'text', ...file,
      content: clipped ? head.text.slice(0, MAX_PREVIEW_TEXT) + '\n\n[...预览截断，全文请下载]' : head.text,
      truncated: head.truncated || clipped,
      ...(head.encoding !== 'utf-8' ? { encoding: head.encoding } : {}),
      ...(head.truncated || clipped ? { note: `文件较大（${formatSize(size)}），预览只显示开头部分；完整内容请下载后查看` } : {}),
    };
  }
  if (OFFICE_PREVIEW_EXTS.has(ext)) {
    // Word / Excel / PPT / 压缩包：走 Python 助手提成文字（Excel 每张表、PPT 每页各一段）
    const res = runOfficeHelper({ mode: 'read', path: r.absPath });
    if (!res.ok) {
      return { kind: 'binary', ...file, note: `${ext} 内容提取不可用（需要 Python）— 可下载后打开` };
    }
    const text = composeOfficeText(res.data);
    return {
      kind: 'text', ...file,
      content: text.length > MAX_PREVIEW_TEXT ? text.slice(0, MAX_PREVIEW_TEXT) + '\n\n[...预览截断]' : text,
    };
  }
  if (ext === 'pdf' || IMAGE_EXTS.has(ext)) {
    // 浏览器原生渲染：前端拿 raw URL 塞 iframe/img
    return { kind: ext === 'pdf' ? 'pdf' : 'image', ...file };
  }
  return { kind: 'binary', ...file };
});

app.get('/api/workspaces/:id/raw', async (request, reply) => {
  const { id } = request.params as any;
  const ws = workspaceService.get(id);
  if (!ws) return reply.status(404).send({ error: '工作区不存在' });
  const q = request.query as any;
  const relPath = String(q.path ?? '');
  const r = resolveWorkspacePath(ws.dir, relPath);
  if (!r.ok) return reply.status(400).send({ error: r.message });
  if (!existsSync(r.absPath) || !statSync(r.absPath).isFile()) {
    return reply.status(404).send({ error: `文件不存在: ${relPath}` });
  }
  const ext = extOf(relPath);
  // 流式转发（REG-40）：不 readFileSync 整个文件 — 多 GB 的产物下载不该先全部进内存
  const size = statSync(r.absPath).size;
  reply.header('Content-Type', MIME[ext] ?? 'application/octet-stream');
  reply.header('Content-Length', String(size));
  reply.header('Cache-Control', 'no-cache');
  reply.header('X-Content-Type-Options', 'nosniff');
  if (ext === 'svg') reply.header('Content-Security-Policy', "sandbox; default-src 'none'; style-src 'unsafe-inline'");
  if (q.download || !MIME[ext] || ext === 'svg') {
    const name = relPath.split(/[\\/]/).pop() || 'file';
    reply.header('Content-Disposition', attachmentDisposition(name));
  }
  return reply.send(createReadStream(r.absPath));
});
}
