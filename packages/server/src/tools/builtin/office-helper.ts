import { spawnSync } from 'child_process';
import { existsSync } from 'fs';
import { join } from 'path';
import { platformConfig } from '../../services/config.js';

/**
 * 文档类内置工具（file_read / docx_read / docx_write）共用的 Python 助手通道。
 * 助手是 skills/_lib/office_text.py（标准库 zipfile + XML，零新依赖）：JSON 走 stdin，JSON 走 stdout。
 */

export type OfficeHelperResult = { ok: true; data: any } | { ok: false; code: string; message: string; retryable?: boolean };

/** 审查 P2：结果缓存 — spawnSync 阻塞事件循环，探测只允许发生一次（缓存 null = 找不到） */
const PYTHON_CMD_CACHE: { cmd?: string | null } = {};
/** 文档助手用到的语法和随仓库带的库要 Python 3.9：从 `python --version` 的输出里认版本，太低的不算 */
export function pythonVersionOk(out: string): boolean {
  const m = /Python (\d+)\.(\d+)/.exec(out || '');
  return !!m && (Number(m[1]) > 3 || (Number(m[1]) === 3 && Number(m[2]) >= 9));
}
export function detectPython(): string | null {
  if (PYTHON_CMD_CACHE.cmd !== undefined) return PYTHON_CMD_CACHE.cmd;
  const isWin = process.platform === 'win32';
  for (const cmd of isWin ? ['python', 'py', 'python3'] : ['python3', 'python']) {
    const r = spawnSync(cmd, ['--version'], { stdio: ['ignore', 'pipe', 'pipe'], shell: isWin, encoding: 'utf-8', timeout: 10_000 });
    if (r.status === 0 && pythonVersionOk(`${r.stdout ?? ''}${r.stderr ?? ''}`)) { PYTHON_CMD_CACHE.cmd = cmd; return cmd; }
  }
  PYTHON_CMD_CACHE.cmd = null;
  return null;
}

export function runOfficeHelper(payload: Record<string, unknown>, timeoutMs = 30_000): OfficeHelperResult {
  const helperPath = join(platformConfig.skillsDir, '_lib', 'office_text.py');
  const python = detectPython();
  const isWin = process.platform === 'win32';
  if (!python) {
    return {
      ok: false,
      code: 'PYTHON_UNAVAILABLE',
      message: 'Python 不可用：文档读写工具（file_read、docx_read / docx_write、xlsx_write、csv_write）需要 Python 3.9 或更高版本，并且在 PATH 里（Windows 上叫 python 或 py，macOS / Linux 上叫 python3）。其余工具不受影响。',
      retryable: false,
    };
  }
  // 老版 Office 文档要靠办公软件转换：平台这边探测一次，把路径传给助手（用户显式设了的优先）
  const converter = process.env.CORAL_SOFFICE_PATH ? null : cachedDocRuntime().officeConverter;
  const r = spawnSync(python, [helperPath], {
    input: JSON.stringify(payload),
    encoding: 'utf-8',
    timeout: timeoutMs,
    windowsHide: true,
    shell: isWin,
    // Windows 下 Python 管道输出默认走 ANSI 代码页 — 打印中文 JSON 直接 UnicodeEncodeError（CI 实测）；
    // 强制 UTF-8 模式跨平台归一
    env: {
      ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8',
      ...(converter ? { CORAL_SOFFICE_PATH: converter } : {}),
    },
  });
  if (r.error) {
    return {
      ok: false,
      code: 'PYTHON_UNAVAILABLE',
      message: `Python 不可用（文档读写工具需要 Python ≥3.9 且在 PATH 中）：${r.error.message}`,
      retryable: false,
    };
  }
  const out = (r.stdout ?? '').trim();
  try {
    const data = JSON.parse(out);
    if (data.ok === false) {
      return { ok: false, code: 'OFFICE_ERROR', message: String(data.error ?? '文档处理失败'), retryable: false };
    }
    return { ok: true, data };
  } catch {
    return { ok: false, code: 'OFFICE_SCRIPT_ERROR', message: `文档脚本异常: ${(r.stderr || out || '无输出').slice(0, 300)}`, retryable: false };
  }
}

/**
 * 助手给的正文 → 给模型看的全文。
 * 有正文时：正文 + 附加内容（页眉页脚、脚注、批注——它们是文档内容的一部分）；提示留在 notes 字段，不拼进正文，
 *           免得模型引用文件内容时把提示一起抄走。
 * 没有正文时（PDF / 图片 / 老版 Office）：提示就是全部内容，直接作为正文返回。
 */
export interface DocRuntime {
  /** 找到的 Python 命令；null = 一个都没找到 */
  python: string | null;
  /** 本机 pip 装的 PDF 库（PyMuPDF 优先用：文字更整齐） */
  fitz: boolean;
  pypdf: boolean;
  /** 随仓库带的 pypdf（skills/_lib/vendor）在不在：在的话任何机器都能读 PDF，不用另装 */
  pypdfBundled: boolean;
  /** 能无头转换老版 Office 文档（.doc / .xls / .ppt）的办公软件（soffice）在哪；null = 没找到 */
  officeConverter: string | null;
}

const DOC_RUNTIME_CACHE: { value?: DocRuntime } = {};
const PROBE_CODE = 'import importlib.util, json, sys; print(json.dumps({"v": list(sys.version_info[:2]), "fitz": importlib.util.find_spec("fitz") is not None, "pypdf": importlib.util.find_spec("pypdf") is not None}))';

/** 办公软件的常见安装位置（PATH 里找不到时再看这里）；名称是依赖 / 工具名 */
const OFFICE_CONVERTER_NAMES = ['soffice.exe', 'soffice', 'soffice.com', 'libreoffice.exe', 'libreoffice'];
export function officeConverterCandidates(platform = process.platform, env: NodeJS.ProcessEnv = process.env): string[] {
  const out: string[] = [];
  for (const dir of (env.PATH || '').split(platform === 'win32' ? ';' : ':')) {
    if (dir) for (const name of OFFICE_CONVERTER_NAMES) out.push(join(dir, name));
  }
  if (platform === 'win32') {
    for (const root of [env.ProgramFiles || 'C:\\Program Files', env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)']) {
      out.push(join(root, 'LibreOffice', 'program', 'soffice.exe'));
    }
  } else if (platform === 'darwin') {
    out.push('/Applications/LibreOffice.app/Contents/MacOS/soffice');
  } else {
    out.push('/usr/lib/libreoffice/program/soffice', '/opt/libreoffice/program/soffice', '/usr/bin/soffice');
  }
  return out;
}

/** 找得到能无头转换老版 Office 文档的办公软件吗：先看 CORAL_SOFFICE_PATH（off = 关掉这条转换），再沿 PATH 和常见安装位置找 */
export function locateOfficeConverter(
  exists: (p: string) => boolean = p => existsSync(p),
  env: NodeJS.ProcessEnv = process.env,
  platform = process.platform,
): string | null {
  const explicit = (env.CORAL_SOFFICE_PATH || '').trim();
  if (explicit.toLowerCase() === 'off') return null;
  if (explicit) return exists(explicit) ? explicit : null;
  for (const candidate of officeConverterCandidates(platform, env)) {
    if (exists(candidate)) return candidate;
  }
  return null;
}

/**
 * 本机有没有 Python、装没装读 PDF 文字层的库、找不找得到能转老版 Office 文档的办公软件。
 * 缺了都不影响其余功能，但 file_read 遇到这类文件只能如实说明——自检和测试据此决定怎么说、怎么验。
 */
export function probeDocRuntime(
  run: (cmd: string, args: string[], input?: string) => { status: number | null; stdout: string } = (cmd, args, input) =>
    spawnSync(cmd, args, { input, encoding: 'utf-8', timeout: 15_000, windowsHide: true, shell: process.platform === 'win32' }),
  candidates: string[] = process.platform === 'win32' ? ['python', 'py', 'python3'] : ['python3', 'python'],
  pypdfBundled: boolean = bundledPypdfPresent(),
): DocRuntime {
  const officeConverter = locateOfficeConverter();
  for (const cmd of candidates) {
    // 探测代码走 stdin（python -）：经 shell 拼命令行时，带引号的 -c 代码会被改写
    const r = run(cmd, ['-'], PROBE_CODE);
    if (r.status !== 0) continue;
    try {
      const libs = JSON.parse(r.stdout.trim());
      // 版本太低（< 3.9）的 Python 不算：助手用到的语法和随仓库带的库都要 3.9
      const v = Array.isArray(libs.v) ? libs.v : [3, 9];
      if (!(v[0] > 3 || (v[0] === 3 && v[1] >= 9))) continue;
      return { python: cmd, fitz: Boolean(libs.fitz), pypdf: Boolean(libs.pypdf), pypdfBundled, officeConverter };
    } catch { /* 输出不是 JSON：换下一个命令 */ }
  }
  return { python: null, fitz: false, pypdf: false, pypdfBundled, officeConverter };
}

/** 随仓库带的 pypdf 在不在（skills/_lib/vendor/pypdf/__init__.py） */
export function bundledPypdfPresent(skillsDir: string = platformConfig.skillsDir): boolean {
  return existsSync(join(skillsDir, '_lib', 'vendor', 'pypdf', '__init__.py'));
}

/** 默认探测的结果只算一次（要拉起 Python，别在每次调用工具时都探） */
export function cachedDocRuntime(): DocRuntime {
  return (DOC_RUNTIME_CACHE.value ??= probeDocRuntime());
}

/** file_read 现在能不能读 PDF 的文字层：本机装了库或随仓库带的 pypdf 在，而且没被 CORAL_PDF_BACKEND=off 关掉 */
export function pdfTextExtractionAvailable(): boolean {
  if ((process.env.CORAL_PDF_BACKEND || '').trim().toLowerCase() === 'off') return false;
  const rt = cachedDocRuntime();
  return rt.fitz || rt.pypdf || rt.pypdfBundled;
}

export function composeOfficeText(data: any): string {
  const notes: string[] = Array.isArray(data.notes) ? data.notes.filter(Boolean).map(String) : [];
  const markdown = typeof data.markdown === 'string' ? data.markdown : '';
  if (!markdown.trim()) return notes.join('\n');
  const parts: string[] = [markdown];
  for (const extra of Array.isArray(data.extras) ? data.extras : []) parts.push(String(extra));
  return parts.join('\n\n');
}
