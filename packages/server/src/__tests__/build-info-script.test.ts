import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collectBuildInfo, writeBuildInfo, readBuildInfoFile } from '../../../../scripts/write-build-info.mjs';

/**
 * 构建身份脚本（scripts/write-build-info.mjs）的纯逻辑：从 git 取"这是哪一版代码"、写进 dist、启动器再读出来。
 * 不碰真实仓库的 git：命令一律换成假的；只有最后一条在真实仓库上跑（不在 git 仓库里时提交号为 null，也算对）。
 */

/** 假的 git：按参数回放；没排练过的命令抛错 */
const fakeGit = (answers: Record<string, string | (() => never)>, calls: string[][] = []) => (cmd: string, args: string[]) => {
  calls.push([cmd, ...args]);
  const key = args.join(' ');
  const answer = answers[key];
  if (answer === undefined) throw new Error(`fake git: 没排练过 ${key}`);
  return typeof answer === 'function' ? answer() : answer;
};

describe('collectBuildInfo：构建那一刻的事实', () => {
  it('在 git 仓库里：HEAD 的完整提交号 + 已跟踪文件有没有改动 + 构建时刻', () => {
    const calls: string[][] = [];
    const info = collectBuildInfo('X:/repo', fakeGit({ 'rev-parse HEAD': '7f0d10a2bb7532f936f1278310d01946856a568b\n', 'status --porcelain --untracked-files=no': '' }, calls), () => new Date('2026-12-25T10:00:00.000Z'));
    expect(info).toEqual({ commit: '7f0d10a2bb7532f936f1278310d01946856a568b', dirty: false, builtAt: '2026-12-25T10:00:00.000Z' });
    // 只问这两句；"有没有改动"不看未跟踪的文件（运行时新建的技能目录不算改动）
    expect(calls).toEqual([['git', 'rev-parse', 'HEAD'], ['git', 'status', '--porcelain', '--untracked-files=no']]);
  });

  it('有未提交的改动 → dirty；不在 git 仓库里（git 报错）→ 提交号与改动都是 null，不猜', () => {
    expect(collectBuildInfo('X:/repo', fakeGit({ 'rev-parse HEAD': 'abc1234\n', 'status --porcelain --untracked-files=no': ' M packages/server/src/index.ts\n' }))).toMatchObject({ commit: 'abc1234', dirty: true });
    expect(collectBuildInfo('X:/repo', fakeGit({ 'rev-parse HEAD': () => { throw new Error('fatal: not a git repository'); } }))).toEqual({ commit: null, dirty: null, builtAt: expect.any(String) });
  });

  it('HEAD 的输出不像提交号（浅克隆的异常、别的输出混进来）→ 当作不知道；此时不再问有没有改动', () => {
    const calls: string[][] = [];
    const info = collectBuildInfo('X:/repo', fakeGit({ 'rev-parse HEAD': 'HEAD\n' }, calls));
    expect(info.commit).toBeNull();
    expect(calls).toHaveLength(1);
  });
});

describe('构建身份的写与读', () => {
  const dir = mkdtempSync(join(tmpdir(), 'coral-build-info-'));
  const dist = join(dir, 'packages', 'server', 'dist');
  afterAll(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));

  it('写进 dist/build-info.json；启动器按服务目录读出来；没有这个文件 → null', () => {
    const info = { commit: '7f0d10a2bb7532f936f1278310d01946856a568b', dirty: true, builtAt: '2026-12-25T10:00:00.000Z' };
    writeBuildInfo(dist, info);
    expect(readBuildInfoFile(join(dir, 'packages', 'server'))).toEqual(info);
    expect(readBuildInfoFile(join(dir, 'nowhere'))).toBeNull();
    // 内容坏了（不是 JSON）也当不知道，不抛
    writeFileSync(join(dist, 'build-info.json'), '{oops', 'utf8');
    expect(readBuildInfoFile(join(dir, 'packages', 'server'))).toBeNull();
  });

  it('真实仓库：要么是 40 位十六进制的提交号，要么（不在 git 仓库里时）是 null', () => {
    const info = collectBuildInfo(join(import.meta.dirname, '..', '..', '..', '..'));
    expect(info.commit === null || /^[0-9a-f]{40}$/.test(info.commit)).toBe(true);
    expect(Number.isFinite(Date.parse(info.builtAt))).toBe(true);
    expect(info.dirty === null || typeof info.dirty === 'boolean').toBe(true);
  });
});
