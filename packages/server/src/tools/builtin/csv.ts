import type { Tool, ToolResult } from '../types.js';
import { toolOk, toolError } from '../types.js';
import { resolveWorkspacePath } from '../workspace-path.js';
import { runOfficeHelper } from './office-helper.js';

/**
 * csv_write — 给 Excel / WPS 用户的 CSV（W-04）。
 * 模型用 fs_write 手写的 CSV 常常没有 BOM（Excel 双击打开中文乱码）、换行和引号转义全靠自觉。
 * 这个工具从 Markdown 表格或 JSON 生成：UTF-8 带 BOM、CRLF 换行、字段按 RFC 4180 转义。
 * 纯文本、给程序读的 CSV 仍然用 fs_write（UTF-8 无 BOM 不变）。
 */

const MAX_CSV_BYTES = 10 * 1024 * 1024;

export const csvWriteTool: Tool = {
  name: 'csv_write',
  description:
    'Write a CSV (.csv / .tsv) file in the bound workspace from a Markdown table or JSON, the way spreadsheet users expect it: ' +
    'UTF-8 with BOM (Excel and WPS open Chinese text without garbling), CRLF line endings, fields containing commas / quotes / newlines quoted per RFC 4180. ' +
    'Input is the same as xlsx_write (a Markdown table, first row = header; or {"columns","rows"}); with several tables only the first is written. ' +
    'Use it when the deliverable is a CSV for people; use fs_write for CSV meant for programs (plain UTF-8, no BOM).',
  inputSchema: {
    type: 'object',
    required: ['path', 'content'],
    properties: {
      path: { type: 'string', description: 'Relative output path, must end with .csv or .tsv' },
      content: { type: 'string', description: 'A Markdown table (first row = header) or JSON ({"columns":[...],"rows":[[...]]})' },
    },
  },
  source: 'builtin',
  permission: 'approval', // 落盘写操作 — 与 fs_write 同策略
  effects: { writesFilesystem: true, idempotent: true }, // 同样的输入生成同样的文件：结果未知时可以直接重做（B5）

  async invoke(input: any, ctx): Promise<ToolResult> {
    const path = String(input?.path ?? '');
    const content = input?.content;
    if (typeof content !== 'string' || !content.trim()) {
      return toolError('BAD_INPUT', 'content 必须为非空字符串');
    }
    if (!/\.(csv|tsv)$/i.test(path)) {
      return toolError('BAD_INPUT', `输出路径必须以 .csv 或 .tsv 结尾: ${path}`);
    }
    if (Buffer.byteLength(content, 'utf-8') > MAX_CSV_BYTES) {
      return toolError('BAD_INPUT', '内容超过 10MB 上限');
    }
    const r = resolveWorkspacePath(ctx.workspaceDir, path);
    if (!r.ok) return toolError(r.code, r.message);

    const res = runOfficeHelper({ mode: 'write_csv', path: r.absPath, content });
    if (!res.ok) return toolError(res.code, res.message, res.retryable);
    const data = res.data as any;

    ctx.emit({
      type: 'artifact',
      payload: { name: path.split(/[\\/]/).pop(), rel: path, path: r.absPath, type: 'file', action: 'create' },
    });
    return toolOk({
      path: String(input?.path),
      rows: Number(data.rows ?? 0),
      cells: Number(data.cells ?? 0),
      encoding: 'utf-8 (BOM)',
      lineEnding: data.lineEnding ?? 'CRLF',
      ...(Number(data.sheetsSkipped ?? 0) > 0 ? { sheetsSkipped: Number(data.sheetsSkipped) } : {}),
      note: '已生成带 BOM 的 CSV，Excel / WPS 双击打开不乱码',
    }, `生成 CSV ${String(input?.path)}（${data.rows} 行${Number(data.sheetsSkipped ?? 0) > 0 ? `，只写了第一张表，另有 ${data.sheetsSkipped} 张没写` : ''}）`);
  },
};
