import type { Tool, ToolResult } from '../types.js';
import { toolOk, toolError } from '../types.js';
import { resolveWorkspacePath } from '../workspace-path.js';
import { runOfficeHelper } from './office-helper.js';

/**
 * pdf_write — 把 Markdown 写成 .pdf。实现走 skills/_lib/office_text.py 的 write_pdf，按本机条件挑一条路：
 * 有办公软件就先生成 Word 再转（版式最全）→ 装了 PyMuPDF 就用它（快，中文字体内嵌）→ 都没有就用标准库自己排
 * （任何机器都能出，中文字体不内嵌、版式简单）。engine 参数可以指定走哪条路。
 */

const MAX_PDF_BYTES = 10 * 1024 * 1024;
export const PDF_ENGINES = ['auto', 'office', 'pymupdf', 'builtin'] as const;

export const pdfWriteTool: Tool = {
  name: 'pdf_write',
  description:
    'Create a PDF file in the bound workspace from Markdown: headings, paragraphs, bullet / numbered lists, tables, quotes, code blocks, ' +
    'links and workspace-relative images. The engine is picked automatically (office software if installed → PyMuPDF → built-in layout); ' +
    'pass engine to force one. Use this — NOT fs_write — when the user asks for a PDF; fs_write cannot write .pdf.',
  inputSchema: {
    type: 'object',
    required: ['path', 'content'],
    properties: {
      path: { type: 'string', description: 'Relative output path, must end with .pdf' },
      content: { type: 'string', description: 'Document content in Markdown' },
      engine: { type: 'string', enum: [...PDF_ENGINES], description: 'auto (default) | office (best layout, needs office software) | pymupdf (fast, needs PyMuPDF) | builtin (always available, simple layout)' },
    },
  },
  source: 'builtin',
  permission: 'approval', // 落盘写操作 — 与 docx_write 同策略
  effects: { writesFilesystem: true, idempotent: true }, // 同样的输入生成同样的文件：结果未知时可以直接重做（B5）

  async invoke(input: any, ctx): Promise<ToolResult> {
    const path = String(input?.path ?? '');
    const content = input?.content;
    if (typeof content !== 'string' || !content.trim()) {
      return toolError('BAD_INPUT', 'content 必须为非空字符串');
    }
    if (!path.toLowerCase().endsWith('.pdf')) {
      return toolError('BAD_INPUT', `输出路径必须以 .pdf 结尾: ${path}（生成 Word 用 docx_write，PowerPoint 用 pptx_write）`);
    }
    if (Buffer.byteLength(content, 'utf-8') > MAX_PDF_BYTES) {
      return toolError('BAD_INPUT', '内容超过 10MB 上限');
    }
    const engine = input?.engine === undefined || input?.engine === null || input?.engine === '' ? 'auto' : String(input.engine);
    if (!(PDF_ENGINES as readonly string[]).includes(engine)) {
      return toolError('BAD_INPUT', `engine 只认 ${PDF_ENGINES.join(' / ')}`);
    }
    const r = resolveWorkspacePath(ctx.workspaceDir, path);
    if (!r.ok) return toolError(r.code, r.message);

    const res = runOfficeHelper({ mode: 'write_pdf', path: r.absPath, content, workspaceDir: ctx.workspaceDir ?? null, engine }, engine === 'office' || engine === 'auto' ? 120_000 : 60_000);
    if (!res.ok) return toolError(res.code, res.message, res.retryable);
    const data = res.data as any;

    ctx.emit({
      type: 'artifact',
      payload: { name: path.split(/[\\/]/).pop(), rel: path, path: r.absPath, type: 'file', action: 'create' },
    });
    const fallbacks: string[] = Array.isArray(data.fallbacks) ? data.fallbacks : [];
    return toolOk({
      path: String(input?.path),
      pages: data.pages ?? null,
      engine: String(data.engine ?? ''),
      engineLabel: String(data.engineLabel ?? ''),
      textChars: data.textChars ?? null,
      fallbacks,
      note: `已生成 PDF（${data.engineLabel ?? data.engine}）${data.pages ? `，共 ${data.pages} 页` : ''}${fallbacks.length ? `；这几条路没走通：${fallbacks.join('；')}` : ''}`,
    }, `生成 PDF ${String(input?.path)}（${data.engine ?? ''}${data.pages ? '，' + data.pages + ' 页' : ''}${fallbacks.length ? '；' + fallbacks.length + ' 条路没走通，已退到下一条' : ''}）`);
  },
};
