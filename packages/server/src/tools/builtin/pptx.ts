import type { Tool, ToolResult } from '../types.js';
import { toolOk, toolError } from '../types.js';
import { resolveWorkspacePath } from '../workspace-path.js';
import { runOfficeHelper } from './office-helper.js';

/**
 * pptx_write — 把 Markdown 大纲写成真正的 .pptx（纯标准库 OOXML）。
 * 第一个一级标题是封面；之后每个标题一页（标题就是页标题）；段落、列表、引用、代码都是要点（列表层级带进去）；
 * 表格画成表格；图片写工作区相对路径。以前"生成 PPT"没有一条走得通：fs_write 往 .pptx 里写的是改了扩展名的文本。
 */

const MAX_PPTX_BYTES = 10 * 1024 * 1024;

export const pptxWriteTool: Tool = {
  name: 'pptx_write',
  description:
    'Create a REAL PowerPoint (.pptx) file in the bound workspace from a Markdown outline. ' +
    'The first "# heading" becomes the cover slide; every following heading starts a new slide and is its title. ' +
    'Paragraphs, bullet / numbered lists (nested levels kept), quotes and code blocks become bullets; Markdown tables become slide tables; ' +
    '![alt](image.png) embeds a workspace-relative image. ' +
    'Use this — NOT fs_write — when the user asks for a presentation / slides; fs_write cannot write .pptx.',
  inputSchema: {
    type: 'object',
    required: ['path', 'content'],
    properties: {
      path: { type: 'string', description: 'Relative output path, must end with .pptx' },
      content: { type: 'string', description: 'Markdown outline: "# title" = cover, "## section" = a slide, bullets / tables under it' },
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
    if (!path.toLowerCase().endsWith('.pptx')) {
      return toolError('BAD_INPUT', `输出路径必须以 .pptx 结尾: ${path}（生成 Word 用 docx_write，PDF 用 pdf_write）`);
    }
    if (Buffer.byteLength(content, 'utf-8') > MAX_PPTX_BYTES) {
      return toolError('BAD_INPUT', '内容超过 10MB 上限');
    }
    const r = resolveWorkspacePath(ctx.workspaceDir, path);
    if (!r.ok) return toolError(r.code, r.message);

    const res = runOfficeHelper({ mode: 'write_pptx', path: r.absPath, content, workspaceDir: ctx.workspaceDir ?? null });
    if (!res.ok) return toolError(res.code, res.message, res.retryable);
    const data = res.data as any;

    ctx.emit({
      type: 'artifact',
      payload: { name: path.split(/[\\/]/).pop(), rel: path, path: r.absPath, type: 'file', action: 'create' },
    });
    return toolOk({
      path: String(input?.path),
      slides: Number(data.slides ?? 0),
      bullets: Number(data.bullets ?? 0),
      tables: Number(data.tables ?? 0),
      images: Number(data.images ?? 0),
      title: String(data.title ?? ''),
      note: '已生成真实 PowerPoint 文稿（.pptx）：封面 + 每个标题一页，要点 / 表格 / 图片按 Markdown 排进去；可用 PowerPoint / WPS 直接打开',
    }, `生成 PowerPoint 文稿 ${String(input?.path)}（${data.slides} 页、${data.bullets} 个要点${Number(data.tables) ? '、' + data.tables + ' 张表' : ''}${Number(data.images) ? '、' + data.images + ' 张图' : ''}）`);
  },
};
