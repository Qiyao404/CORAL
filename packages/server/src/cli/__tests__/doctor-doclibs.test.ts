import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * coral doctor 的"文档工具运行条件"一项：Python 在不在（版本够不够）、读 PDF 文字层的库有没有（随仓库带的 pypdf，或本机装的）。
 * 缺了都不算故障（其余文档功能照常），但要把"缺什么、怎么补"说清楚——不然模型只能如实回一句"读不了"，用户不知道该装什么。
 */
const tmp = mkdtempSync(join(tmpdir(), 'coral-doctor-doclibs-'));
process.env.DATABASE_PATH = join(tmp, 'doctor.db');
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const { checkDocRuntime } = await import('../doctor.js');
const { probeDocRuntime, pythonVersionOk } = await import('../../tools/builtin/office-helper.js');

describe('coral doctor — 文档工具的运行条件', () => {
  it('没有 Python：提醒安装，是提醒不是故障', () => {
    const c = checkDocRuntime({ python: null, fitz: false, pypdf: false, pypdfBundled: true, officeConverter: null });
    expect(c.id).toBe('doclibs');
    expect(c.status).toBe('warn');
    expect(c.summary).toContain('没找到可用的 Python');
    expect(c.fix).toContain('Python 3.9');
  });

  it('有 Python、随仓库带的和本机装的解析库都没有（仓库不完整）：说清只影响 PDF，并给两条补法', () => {
    const c = checkDocRuntime({ python: 'python', fitz: false, pypdf: false, pypdfBundled: false, officeConverter: null });
    expect(c.status).toBe('warn');
    expect(c.summary).toContain('没有读 PDF 文字层的库');
    expect(c.summary).toContain('只能报页数');
    expect(c.fix).toContain('skills/_lib/vendor');
    expect(c.fix).toContain('pip install pypdf');
  });

  it('本机一个库都没装、只靠随仓库带的 pypdf：通过，并写明是随仓库带的', () => {
    const c = checkDocRuntime({ python: 'python', fitz: false, pypdf: false, pypdfBundled: true, officeConverter: null });
    expect(c.status).toBe('ok');
    expect(c.summary).toContain('pypdf（随仓库带）');
    expect(c.detail).toContain('老版 .doc / .ppt'); // 没有办公软件：只有 .doc / .ppt 读不了
    expect(c.detail).toContain('.xls 不用办公软件');
  });

  it('本机也装了库：都写出来；有办公软件就没有老格式那一句', () => {
    const both = checkDocRuntime({ python: 'py', fitz: true, pypdf: true, pypdfBundled: true, officeConverter: 'C:/soffice.exe' });
    expect(both.status).toBe('ok');
    expect(both.summary).toContain('PyMuPDF + pypdf（随仓库带）');
    expect(both.summary).toContain('（py）');
    expect(both.summary).toContain('可经办公软件转换后读取，.xls 直接读');
    expect(both.detail).toBeUndefined();
    const installedOnly = checkDocRuntime({ python: 'python', fitz: false, pypdf: true, pypdfBundled: false, officeConverter: '/usr/bin/soffice' });
    expect(installedOnly.summary).toContain('PDF 解析库 pypdf，');
    expect(installedOnly.summary).not.toContain('随仓库带');
  });

  it('Python 版本太低不算有：3.8 和 2.7 不行，3.9 起行；探测到低版本时换下一个命令', () => {
    expect(pythonVersionOk('Python 3.8.10')).toBe(false);
    expect(pythonVersionOk('Python 2.7.18')).toBe(false);
    expect(pythonVersionOk('Python 3.9.6')).toBe(true);
    expect(pythonVersionOk('Python 3.12.1')).toBe(true);
    expect(pythonVersionOk('随便什么')).toBe(false);
    const calls: string[] = [];
    const run = (cmd: string, args: string[]) => {
      calls.push(cmd);
      if (args[0] !== '-') return { status: 0, stdout: '' };
      return { status: 0, stdout: cmd === 'python3' ? '{"v": [3, 8], "fitz": false, "pypdf": true}\n' : '{"v": [3, 11], "fitz": false, "pypdf": false}\n' };
    };
    expect(probeDocRuntime(run, ['python3', 'python'], false)).toMatchObject({ python: 'python', fitz: false, pypdf: false, pypdfBundled: false });
    expect(calls).toEqual(['python3', 'python']);
  });

  it('探测：一个命令不可用就换下一个；输出不是 JSON 也换下一个；探测代码走 stdin 而不是命令行', () => {
    const calls: Array<[string, string[], string | undefined]> = [];
    const run = (cmd: string, args: string[], input?: string) => {
      calls.push([cmd, args, input]);
      if (args[0] !== '-') return { status: 0, stdout: 'not json' }; // 只有从 stdin 喂探测代码才会得到 JSON
      if (cmd === 'python') return { status: 1, stdout: '' }; // 装了但起不来
      if (cmd === 'py') return { status: 0, stdout: '{"fitz": false, "pypdf": true}\n' };
      return { status: 0, stdout: 'not json' };
    };
    expect(probeDocRuntime(run, ['python', 'py', 'python3'])).toMatchObject({ python: 'py', fitz: false, pypdf: true });
    expect(calls.map(c => c[0])).toEqual(['python', 'py']);
    expect(calls[0][1]).toEqual(['-']); // 经 shell 拼命令行时带引号的 -c 代码会被改写，所以走 stdin
    expect(calls[0][2]).toContain('find_spec');
    expect(probeDocRuntime(() => ({ status: null, stdout: '' }), ['python3'])).toMatchObject({ python: null, fitz: false, pypdf: false });
  });

  it('这台机器：结论与 file_read 读 PDF 用的是同一个探测', () => {
    const rt = probeDocRuntime();
    const c = checkDocRuntime(rt);
    expect(c.id).toBe('doclibs');
    expect(c.status).toBe(rt.python && (rt.fitz || rt.pypdf || rt.pypdfBundled) ? 'ok' : 'warn');
  });
});
