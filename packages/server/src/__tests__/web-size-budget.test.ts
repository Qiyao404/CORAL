import { describe, it, expect, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'os';
import { join } from 'node:path';
import { checkWebSize, measureWebSize, renderWebSizeReport, WEB_SIZE_BUDGET_KB } from '../../../../scripts/check-web-size.mts';

/**
 * A17 · 前端包体积预算（2026-12-30）：入口 / 最大分包 / 全部 JS（gzip 后）各有一个写死的上限，超限即红。
 * 这里用假的构建产物验证"量得对、超了会报、没构建会明说"；真实产物的核对由 CI 在构建之后跑同一个脚本。
 */

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
function assets(files: Record<string, string>): string {
  const dir = join(mkdtempSync(join(tmpdir(), 'coral-web-size-')), 'assets');
  dirs.push(join(dir, '..'));
  mkdirSync(dir, { recursive: true });
  for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
  return dir;
}
// 重复的字符 gzip 后几乎不占体积——要造出"真的更大"的文件得用不可压缩的随机字节
const incompressible = (bytes: number, _seed = 0) => randomBytes(bytes);

describe('A17 · 前端包体积预算', () => {
  it('量得对：入口按名字认，最大分包按 gzip 后的大小认，总量是全部 .js 之和；超限逐项报"实测 / 预算 / 超出"', () => {
    const dir = assets({ 'index-abc123.js': incompressible(40_000, 7), 'BigPage-x.js': incompressible(80_000, 11), 'SmallPage-y.js': incompressible(5_000, 13), 'index-abc123.css': 'body{}' });
    const measured = measureWebSize(dir);
    expect(measured.ok).toBe(true);
    expect(measured.assets.map(a => a.name)).toEqual(['BigPage-x.js', 'SmallPage-y.js', 'index-abc123.js']); // .css 不算
    expect(measured.entry?.name).toBe('index-abc123.js');
    expect(measured.largest?.name).toBe('BigPage-x.js');
    expect(measured.totalGzipKb).toBeCloseTo(measured.assets.reduce((n, a) => n + a.gzipKb, 0), 6);

    const tight = checkWebSize(dir, { entry: 10, largestChunk: 50, totalJs: 100 });
    expect(tight.ok).toBe(false);
    expect(tight.problems).toHaveLength(3);
    expect(tight.problems[0]).toMatch(/^入口脚本 entry：实测 [\d.]+ KB \/ 预算 10 KB，超出 [\d.]+ KB（gzip 后）$/);
    expect(renderWebSizeReport(tight, { entry: 10, largestChunk: 50, totalJs: 100 })).toContain('✗ 入口脚本 entry');

    const roomy = checkWebSize(dir, { entry: 1000, largestChunk: 1000, totalJs: 1000 });
    expect(roomy.ok).toBe(true);
    expect(renderWebSizeReport(roomy, { entry: 1000, largestChunk: 1000, totalJs: 1000 })).toContain('✓ 都在预算内');
  });

  it('没构建 / 入口脚本找不到 → 明说，不悄悄算过', () => {
    const missing = checkWebSize(join(tmpdir(), 'coral-no-such-assets-dir'));
    expect(missing.ok).toBe(false);
    expect(missing.problems[0]).toContain('先 npm run build:web');
    const noEntry = checkWebSize(assets({ 'ChatPage-z.js': 'console.log(1)' }), { entry: 1000, largestChunk: 1000, totalJs: 1000 });
    expect(noEntry.ok).toBe(false);
    expect(noEntry.problems[0]).toContain('index-*.js');
    expect(measureWebSize(assets({})).problems[0]).toContain('没有 .js');
  });

  it('预算是三个写死的数（入口 / 最大分包 / 全部 JS，KB），入口与最大分包都不超过 200 KB、全部不超过 1 MB', () => {
    expect(Object.keys(WEB_SIZE_BUDGET_KB).sort()).toEqual(['entry', 'largestChunk', 'totalJs']);
    expect(WEB_SIZE_BUDGET_KB.entry).toBeGreaterThan(100);
    expect(WEB_SIZE_BUDGET_KB.largestChunk).toBeLessThanOrEqual(200);
    expect(WEB_SIZE_BUDGET_KB.totalJs).toBeLessThanOrEqual(1024);
  });
});
