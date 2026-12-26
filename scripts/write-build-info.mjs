// 不带 shebang：这个脚本被测试 import，而 CRLF 检出时 shebang 剥不掉，会让整份测试文件加载失败（REG-84）。一律经 node 调用
/**
 * 写构建身份（2026-12-25）
 *
 * 服务端构建（tsc）之后跑一步，把"这是哪一版代码构建出来的"落到 packages/server/dist/build-info.json。
 * 健康接口（GET /api/health）据此回答 commit / builtAt，设置页显示；启动器 coral.mjs 启动前也打印一遍。
 * 要回答的只有一个问题：现在答话的进程，跑的是不是我刚构建的那一版？
 *
 * 为什么在构建时写、不在运行时读 git：运行时读到的 HEAD 可能比构建产物新（构建之后又改了代码、又提交了），
 * 那会把一份旧构建说成新提交。构建那一刻的事实才是事实。
 *
 *   commit   HEAD 的完整提交号；不在 git 仓库里（下载的压缩包）、或没有 git 命令 → null
 *   dirty    已跟踪的文件有没有未提交的改动（未跟踪的新文件不算）；拿不到 → null
 *   builtAt  构建时刻
 * 拿不到的一律写 null，由显示的一方如实说"未知"——不拿别的值顶替。
 *
 * 用法：node scripts/write-build-info.mjs   （服务端的 npm run build 会自动带上）
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const BUILD_INFO_FILE = 'build-info.json';

const defaultRun = (cmd, args, opts) => execFileSync(cmd, args, { ...opts, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024, windowsHide: true });

/** 构建那一刻的事实。`run` 可换（测试用假的 git） */
export function collectBuildInfo(root, run = defaultRun, now = () => new Date()) {
  const git = args => run('git', args, { cwd: root });
  let commit = null;
  let dirty = null;
  try {
    const head = String(git(['rev-parse', 'HEAD'])).trim();
    // 只在输出确实像一个提交号时才采信（分支名、报错文本混进来都不算）
    if (/^[0-9a-f]{7,40}$/.test(head)) {
      commit = head;
      dirty = String(git(['status', '--porcelain', '--untracked-files=no'])).trim() !== '';
    }
  } catch {
    /* 不在 git 仓库里，或者没有 git 命令：提交号与改动都保持 null */
  }
  return { commit, dirty, builtAt: now().toISOString() };
}

export function writeBuildInfo(distDir, info) {
  mkdirSync(distDir, { recursive: true });
  writeFileSync(join(distDir, BUILD_INFO_FILE), JSON.stringify(info, null, 2) + '\n', 'utf8');
}

/** 启动器用：按服务目录（packages/server）读 dist/build-info.json；没有、或内容坏了 → null */
export function readBuildInfoFile(serverDir) {
  try {
    const raw = JSON.parse(readFileSync(join(serverDir, 'dist', BUILD_INFO_FILE), 'utf8'));
    return raw && typeof raw === 'object' ? raw : null;
  } catch {
    return null;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const info = collectBuildInfo(REPO_ROOT);
  writeBuildInfo(join(REPO_ROOT, 'packages', 'server', 'dist'), info);
  console.log(`构建身份：${info.commit ?? '（不在 git 仓库里）'}${info.dirty ? '（含未提交的改动）' : ''} · ${info.builtAt}`);
}
