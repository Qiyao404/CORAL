import type { Tool, ToolResult } from '../types.js';
import { toolOk, toolError } from '../types.js';
import { resolveWorkspacePath } from '../workspace-path.js';
import { composeOfficeText, runOfficeHelper } from './office-helper.js';

/**
 * 真实 .docx 读/写（M1 补强；2027-01-01 换成结构化读写）。实现走 skills/_lib/office_text.py
 * （Python 标准库 zipfile + OOXML，零新依赖）。
 *
 *  · docx_read  — auto 权限：读成 Markdown（标题层级 / 列表 / 表格 / 加粗斜体），页眉页脚、脚注、批注附在正文后
 *  · docx_write — approval 权限：把 Markdown 写成带样式表、编号定义、页脚页码的真 .docx
 */

const MAX_DOCX_BYTES = 10 * 1024 * 1024;

/** 预览用：抽取 .docx 全文（复用读工具同一通道；失败返回 null） */
export function extractDocxText(absPath: string): string | null {
  const res = runOfficeHelper({ mode: 'read', path: absPath });
  if (!res.ok) return null;
  const text = composeOfficeText(res.data);
  return text || null;
}

export const docxReadTool: Tool = {
  name: 'docx_read',
  description:
    'Read a .docx (Word) file in the bound workspace and return its content as Markdown: ' +
    'headings (#), bullet / numbered lists, tables, bold / italic, code blocks; header, footer, footnotes and comments follow the body. ' +
    'Other formats are not handled here: use file_read for Excel / PowerPoint / zip / text, and fs_read only for source code.',
  inputSchema: {
    type: 'object',
    required: ['path'],
    properties: { path: { type: 'string', description: 'Relative path to the .docx file' } },
  },
  source: 'builtin',
  permission: 'auto',
  effects: { idempotent: true },
  isConcurrencySafe: true,
  maxResultSizeChars: 24_000,

  async invoke(input: any, ctx): Promise<ToolResult> {
    const path = String(input?.path ?? '');
    if (!path.toLowerCase().endsWith('.docx')) {
      return toolError('BAD_INPUT', 'docx_read 只读 .docx 文件。Excel / PPT / 压缩包 / 文本请用 file_read');
    }
    const r = resolveWorkspacePath(ctx.workspaceDir, path);
    if (!r.ok) return toolError(r.code, r.message);

    const res = runOfficeHelper({ mode: 'read', path: r.absPath });
    if (!res.ok) return toolError(res.code, res.message, res.retryable);
    const data = res.data as any;
    const meta = data.meta ?? {};
    const notes: string[] = Array.isArray(data.notes) ? data.notes.filter(Boolean) : [];
    return toolOk({
      path: String(input?.path),
      title: String(meta.title ?? ''),
      count: Number(meta.nonEmptyParagraphs ?? 0),
      text: composeOfficeText(data),
      meta,
      notes,
    }, `读取 Word 文档 ${String(input?.path)}（${meta.tables ?? 0} 张表格${notes.length ? '；' + notes.join('；') : ''}）`);
  },
};

export const docxWriteTool: Tool = {
  name: 'docx_write',
  description:
    'Create a REAL Word (.docx) file in the bound workspace from Markdown: # headings, **bold** / *italic* / `code`, ' +
    'bullet and numbered lists (nested), tables (| a | b | with a --- row), > quotes, ```code blocks```, links, ' +
    '![alt](image.png) with a workspace-relative image path, --- rules. Plain lines become paragraphs. ' +
    'Optional template: default (宋体 12pt, 1.5 line spacing, page numbers) / report (centered title, 2-char first-line indent, title in header) / ' +
    'official (公文 layout: 小标宋 22pt title, 仿宋 16pt body, 28pt line spacing, GB margins, — X — page numbers). ' +
    'Optional styles overrides individual things: font, asciiFont, size, lineSpacing (1.5 or "28pt"), spaceAfter, firstLineIndent, headingFont, headingSize, headingBold, titleAlign, margins (cm), pageNumbers, header. ' +
    'Use this — NOT fs_write — when the user asks for a Word document; fs_write would produce a fake .docx containing plain text.',
  inputSchema: {
    type: 'object',
    required: ['path', 'content'],
    properties: {
      path: { type: 'string', description: 'Relative output path, must end with .docx' },
      content: { type: 'string', description: 'Document content in Markdown' },
      template: {
        type: 'string', enum: ['default', 'report', 'official'], default: 'default',
        description: 'Layout template. official = Chinese official document (公文) layout; report = centered title + first-line indent + title in page header; default = plain.',
      },
      styles: {
        type: 'object',
        description: 'Override individual style values on top of the template. Keys: font (CJK font name), asciiFont, size (pt, 5-72), lineSpacing (multiple like 1.5, or exact like "28pt"), spaceAfter (pt), firstLineIndent (chars 0-4), headingFont, headingSize (pt of H1), headingBold, titleAlign (center|left), margins ({top,right,bottom,left} in cm, 1-6), pageNumbers (boolean), header (text, "" = none). Unknown keys are rejected with the list of valid keys.',
      },
    },
  },
  source: 'builtin',
  permission: 'approval', // 落盘写操作 — 与 fs_write 同策略
  effects: { writesFilesystem: true, idempotent: true }, // 同样的输入生成同样的文档：结果未知时可以直接重做（B5）

  async invoke(input: any, ctx): Promise<ToolResult> {
    const path = String(input?.path ?? '');
    const content = input?.content;
    if (typeof content !== 'string' || !content.trim()) {
      return toolError('BAD_INPUT', 'content 必须为非空字符串');
    }
    if (!path.toLowerCase().endsWith('.docx')) {
      return toolError('BAD_INPUT', `输出路径必须以 .docx 结尾: ${path}（生成纯文本请用 fs_write）`);
    }
    if (Buffer.byteLength(content, 'utf-8') > MAX_DOCX_BYTES) {
      return toolError('BAD_INPUT', '内容超过 10MB 上限');
    }
    const r = resolveWorkspacePath(ctx.workspaceDir, path);
    if (!r.ok) return toolError(r.code, r.message);

    const template = input?.template === undefined || input?.template === null || input?.template === '' ? 'default' : String(input.template);
    const styles = input?.styles === undefined || input?.styles === null ? undefined : input.styles;
    if (styles !== undefined && (typeof styles !== 'object' || Array.isArray(styles))) {
      return toolError('BAD_INPUT', 'styles 要是一个对象（逐项覆盖模板样式），比如 {"font": "楷体", "size": 14}');
    }
    const res = runOfficeHelper({ mode: 'write', path: r.absPath, content, workspaceDir: ctx.workspaceDir ?? null, template, styles });
    if (!res.ok) return toolError(res.code, res.message, res.retryable);
    const data = res.data as any;

    ctx.emit({
      type: 'artifact',
      payload: { name: path.split(/[\\/]/).pop(), rel: path, path: r.absPath, type: 'file', action: 'create' },
    });
    const counts = [
      `${Number(data.paragraphs ?? 0)} 段`,
      Number(data.tables ?? 0) > 0 ? `${data.tables} 张表格` : '',
      Number(data.images ?? 0) > 0 ? `${data.images} 张图片` : '',
    ].filter(Boolean).join('、');
    const used = String(data.template ?? template);
    const templateLabel = used === 'official' ? '公文版式' : used === 'report' ? '报告版式' : '默认版式';
    return toolOk({
      path: String(input?.path),
      paragraphs: Number(data.paragraphs ?? 0),
      tables: Number(data.tables ?? 0),
      images: Number(data.images ?? 0),
      lists: Number(data.lists ?? 0),
      empty: Number(data.empty ?? 0),
      template: used,
      style: data.style ?? null,
      note: `已生成真实 Word 文档（${templateLabel}，带样式表、列表编号${used === 'official' ? '、单双面页码' : '和页脚页码'}），可用 Word / WPS 直接打开`,
    }, `生成 Word 文档 ${String(input?.path)}（${templateLabel}；${counts}）`);
  },
};

export const docxTools: Tool[] = [docxReadTool, docxWriteTool];
