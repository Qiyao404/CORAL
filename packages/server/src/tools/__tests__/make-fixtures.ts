import { spawnSync } from 'child_process';
import { mkdirSync } from 'fs';
import { join, resolve } from 'path';
import { detectPython } from '../builtin/office-helper.js';

/**
 * 测试用的文档样本：由 scripts/make-doc-fixtures.py 在临时目录里现生成（纯标准库、逐字节确定），生成器是唯一的出处。
 */
const REPO_ROOT = resolve(__dirname, '..', '..', '..', '..', '..');
const done = new Set<string>();

export async function ensureDocFixtures(dir: string): Promise<string> {
  if (done.has(dir)) return dir;
  mkdirSync(dir, { recursive: true });
  const isWin = process.platform === 'win32';
  const r = spawnSync(detectPython(), [join(REPO_ROOT, 'scripts', 'make-doc-fixtures.py'), dir], {
    encoding: 'utf-8', timeout: 30_000, windowsHide: true, shell: isWin,
    env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
  });
  if (r.status !== 0) {
    throw new Error(`文档样本生成失败（需要 Python ≥3.9）：${(r.stderr || r.stdout || '').slice(0, 300)}`);
  }
  done.add(dir);
  return dir;
}
