import type { Tool, ToolResult } from '../types.js';
import { toolOk, toolError } from '../types.js';
import { resolveWorkspacePath } from '../workspace-path.js';
import { runOfficeHelper } from './office-helper.js';

/**
 * xlsx_write — 从 Markdown 表格或 JSON 生成真正的 .xlsx（W-03）。
 * 以前"写 Excel"只有两条路，都走不通：fs_write 往 .xlsx 里写的是改了扩展名的文本（现在被拦下）；
 * code-exec 的沙箱不允许读写文件。实现走 skills/_lib/office_text.py 的 write_xlsx（纯标准库）：
 * 表头加粗带底色并冻结、自动筛选、列宽按内容；数字 / 日期 / 百分比 / 布尔 / 公式按类型写，Excel 打开就能算。
 */

const MAX_XLSX_BYTES = 10 * 1024 * 1024;

export const xlsxWriteTool: Tool = {
  name: 'xlsx_write',
  description:
    'Create a REAL Excel (.xlsx) file in the bound workspace from Markdown tables or JSON. ' +
    'Markdown: a "# / ## heading" names the sheet, each table becomes a sheet (first row = header). ' +
    'JSON: {"sheets":[{"name","columns","rows"}]} or a single {"columns","rows"}. ' +
    'Numbers, dates (YYYY-MM-DD), percentages (12.5%), TRUE/FALSE and formulas (=SUM(B2:B9)) are written as their types; ' +
    'the header row is styled and frozen with an autofilter; column widths follow the content. ' +
    'Use this — NOT fs_write — when the user asks for Excel; fs_write cannot write .xlsx (CSV still uses fs_write).',
  inputSchema: {
    type: 'object',
    required: ['path', 'content'],
    properties: {
      path: { type: 'string', description: 'Relative output path, must end with .xlsx' },
      content: { type: 'string', description: 'Markdown tables (heading = sheet name) or JSON ({"sheets":[{"name","columns","rows"}]})' },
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
    if (!path.toLowerCase().endsWith('.xlsx')) {
      return toolError('BAD_INPUT', `输出路径必须以 .xlsx 结尾: ${path}（写 CSV 请用 fs_write，扩展名 .csv）`);
    }
    if (Buffer.byteLength(content, 'utf-8') > MAX_XLSX_BYTES) {
      return toolError('BAD_INPUT', '内容超过 10MB 上限');
    }
    const r = resolveWorkspacePath(ctx.workspaceDir, path);
    if (!r.ok) return toolError(r.code, r.message);

    const res = runOfficeHelper({ mode: 'write_xlsx', path: r.absPath, content });
    if (!res.ok) return toolError(res.code, res.message, res.retryable);
    const data = res.data as any;

    ctx.emit({
      type: 'artifact',
      payload: { name: path.split(/[\\/]/).pop(), rel: path, path: r.absPath, type: 'file', action: 'create' },
    });
    return toolOk({
      path: String(input?.path),
      sheets: Number(data.sheets ?? 0),
      rows: Number(data.rows ?? 0),
      cells: Number(data.cells ?? 0),
      sheetNames: Array.isArray(data.names) ? data.names : [],
      note: '已生成真实 Excel 工作簿（.xlsx），可用 Excel / WPS 直接打开',
    }, `生成 Excel 文档 ${String(input?.path)}（${data.sheets} 张表、${data.rows} 行）`);
  },
};
