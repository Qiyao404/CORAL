import { describe, it, expect, afterAll } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, existsSync, writeFileSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { cleanupScratchDirs, teardown } from '../test-teardown.js';

/**
 * "测试的收尾"本身也要被测：删错会误伤正在同时跑的另一轮测试，漏删会在系统临时目录里攒垃圾。
 * 2026-12-17：统一前置文件第一版只建不删，一个上午在系统临时目录里攒了一千多个目录。
 * 这里全部在自己的临时目录里演练，不碰系统临时目录里真实存在的东西。
 */
describe('服务端单测的统一收尾：清理临时数据目录', () => {
  const root = mkdtempSync(join(tmpdir(), 'coral-teardown-test-'));
  afterAll(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const NOW = Date.now();
  /** 建一个目录（可带一个文件），并把修改时间拨到 ageMs 毫秒之前 */
  const make = (name: string, ageMs = 0, withFile = false) => {
    const dir = join(root, name);
    mkdirSync(dir, { recursive: true });
    if (withFile) writeFileSync(join(dir, 'coral.db'), 'x');
    const at = new Date(NOW - ageMs);
    utimesSync(dir, at, at);
    return dir;
  };

  it('建它的进程已经不在了 → 删（连同里面的文件），哪怕目录是刚建的', () => {
    const gone = make('coral-test-scratch-99999999-abc', 0, true);
    expect(existsSync(join(gone, 'coral.db'))).toBe(true); // 前提：里面确实有文件
    cleanupScratchDirs({ tmpDir: root, now: NOW, isAlive: () => false });
    expect(existsSync(gone)).toBe(false);
  });

  it('建它的进程还在（另一轮测试正在同时跑）→ 一点不动', () => {
    const busy = make('coral-test-scratch-424242-xyz', 0, true);
    cleanupScratchDirs({ tmpDir: root, now: NOW, isAlive: pid => pid === 424242 });
    expect(existsSync(join(busy, 'coral.db'))).toBe(true);
  });

  it('旧格式的目录名（没有进程号）：超过 10 分钟没动 → 删；还没到 10 分钟 → 先留着', () => {
    const old = make('coral-test-scratch-01PjVe', 11 * 60_000);
    const fresh = make('coral-test-scratch-01XSnx', 9 * 60_000);
    cleanupScratchDirs({ tmpDir: root, now: NOW, isAlive: () => true });
    expect(existsSync(old)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
  });

  it('进程号显示还活着（多半是被别的程序复用了），但目录早就没动了 → 照样删', () => {
    const ancient = make('coral-test-scratch-777-stale', 3 * 60 * 60_000);
    cleanupScratchDirs({ tmpDir: root, now: NOW, isAlive: () => true });
    expect(existsSync(ancient)).toBe(false);
  });

  it('不是这套测试留下的目录、同名前缀的普通文件 → 都不碰', () => {
    const other = make('coral-llm-extras-keep', 60 * 60_000);
    const file = join(root, 'coral-test-scratch-not-a-dir');
    writeFileSync(file, 'x');
    const at = new Date(NOW - 60 * 60_000);
    utimesSync(file, at, at); // 即使很旧、进程也早没了，文件也不归它管
    cleanupScratchDirs({ tmpDir: root, now: NOW, isAlive: () => false });
    expect(existsSync(other)).toBe(true);
    expect(existsSync(file)).toBe(true);
  });

  it('装配：运行器配置的 globalSetup 指向这个文件，且它导出了 teardown（没挂上，目录就会悄悄攒起来）', () => {
    const config = readFileSync(new URL('../../vitest.config.ts', import.meta.url), 'utf8');
    expect(config).toMatch(/globalSetup:\s*\[[^\]]*'src\/test-teardown\.ts'[^\]]*\]/);
    expect(typeof teardown).toBe('function');
  });
});
