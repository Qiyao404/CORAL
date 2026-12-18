import { readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * 服务端单测的统一收尾（vitest 的 globalSetup 里导出的 `teardown`：在主进程里跑，此时工作进程都已退出。
 * vitest 5 起没有单独的 globalTeardown 配置项了——收尾函数写在 globalSetup 文件里）。
 *
 * 统一前置文件（test-setup.ts）会为每个测试文件建一个临时数据目录。工作进程是被运行器直接结束的，
 * 退出钩子不会执行（实测），数据库句柄也要等进程结束才释放——所以删目录这件事放到这里：
 * 所有测试跑完之后再删。
 *
 * 删哪些：目录名形如 coral-test-scratch-<进程号>-<随机串>，且
 *  · 那个进程已经不在了（本轮测试自己的目录：工作进程此时都已退出）；或者
 *  · 目录超过 10 分钟没动过（旧格式命名、或进程号已经无法判断的残留）。
 * 正在同时跑的另一轮测试，它的工作进程还活着，它正在用的目录不会被碰。
 */

const PREFIX = 'coral-test-scratch-';
const STALE_MS = 10 * 60_000;

export interface TeardownOptions {
  /** 临时目录（默认系统临时目录） */
  tmpDir?: string;
  /** 当前时间戳（毫秒）；测试用假时钟 */
  now?: number;
  /** 判断某个进程号是否还活着；测试注入 */
  isAlive?: (pid: number) => boolean;
}

export function cleanupScratchDirs(options: TeardownOptions = {}): void {
  const dir = options.tmpDir ?? tmpdir();
  const now = options.now ?? Date.now();
  const isAlive = options.isAlive ?? ((pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  });
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!name.startsWith(PREFIX)) continue;
    const path = join(dir, name);
    try {
      if (!statSync(path).isDirectory()) continue;
      const match = /^coral-test-scratch-(\d+)-/.exec(name);
      const ownerGone = match !== null && !isAlive(Number(match[1]));
      const stale = statSync(path).mtimeMs < now - STALE_MS;
      if (ownerGone || stale) rmSync(path, { recursive: true, force: true, maxRetries: 5 });
    } catch {
      /* 删不掉的不挡测试结果：下一轮还会再来清 */
    }
  }
}

/** vitest 在所有测试跑完后调用（配置见 vitest.config.ts 的 globalSetup） */
export function teardown(): void {
  cleanupScratchDirs();
}
