/**
 * 前端包体积预算（A17，2026-12-30，线缆字节预算）。
 *
 * 入口脚本一旦悄悄长回去，页面首屏就慢——这里把它变成一个机器守的数：
 *   · entry         入口脚本 index-*.js（gzip 后）
 *   · largestChunk  最大的单个页面分包（gzip 后）——防止某个页面把大依赖整包带进来
 *   · totalJs       全部 JS 分摊到用户下载前的总量（gzip 后）
 * 只量、不猜：读构建产物 packages/server/public/assets，没构建就明确报"没找到"。
 * 超限 → 逐项打印"实测 / 预算 / 超出"，退出码 1。预算按当前实测上浮约 10% 定，写死在下面；
 * 要调预算请连同这里的说明一起改，并在验证记录里记下当时的原因。
 *
 * 用法：npx tsx scripts/check-web-size.mts            （CI 在构建之后跑）
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const WEB_ASSETS_DIR = join(REPO_ROOT, 'packages', 'server', 'public', 'assets');

/** 预算（KB，gzip 后；1 KB = 1024 字节）。定于 2026-12-30：当时实测上浮约 10% */
export const WEB_SIZE_BUDGET_KB = { entry: 150, largestChunk: 140, totalJs: 420 } as const;

export interface AssetSize { name: string; rawKb: number; gzipKb: number }
export interface WebSizeReport {
  ok: boolean;
  assets: AssetSize[];
  entry: AssetSize | null;
  largest: AssetSize | null;
  totalGzipKb: number;
  problems: string[];
}

export function measureWebSize(assetsDir: string = WEB_ASSETS_DIR): WebSizeReport {
  const report: WebSizeReport = { ok: true, assets: [], entry: null, largest: null, totalGzipKb: 0, problems: [] };
  if (!existsSync(assetsDir)) {
    report.ok = false;
    report.problems.push(`没找到构建产物 ${assetsDir}——先 npm run build:web`);
    return report;
  }
  for (const name of readdirSync(assetsDir).filter(n => n.endsWith('.js')).sort()) {
    const buf = readFileSync(join(assetsDir, name));
    report.assets.push({ name, rawKb: buf.length / 1024, gzipKb: gzipSync(buf, { level: 9 }).length / 1024 });
  }
  if (report.assets.length === 0) {
    report.ok = false;
    report.problems.push(`${assetsDir} 里没有 .js——先 npm run build:web`);
    return report;
  }
  report.entry = report.assets.find(a => /^index-[A-Za-z0-9_-]+\.js$/.test(a.name)) ?? null;
  if (!report.entry) {
    report.ok = false;
    report.problems.push('没找到入口脚本 index-*.js（构建产物的命名变了？更新这里的匹配规则）');
  }
  report.largest = [...report.assets].sort((a, b) => b.gzipKb - a.gzipKb)[0];
  report.totalGzipKb = report.assets.reduce((n, a) => n + a.gzipKb, 0);
  return report;
}

export function checkWebSize(assetsDir: string = WEB_ASSETS_DIR, budget: Record<keyof typeof WEB_SIZE_BUDGET_KB, number> = WEB_SIZE_BUDGET_KB): WebSizeReport {
  const report = measureWebSize(assetsDir);
  if (!report.ok) return report;
  const over = (label: string, actual: number, limit: number) => {
    if (actual > limit) report.problems.push(`${label}：实测 ${actual.toFixed(1)} KB / 预算 ${limit} KB，超出 ${(actual - limit).toFixed(1)} KB（gzip 后）`);
  };
  if (report.entry) over('入口脚本 entry', report.entry.gzipKb, budget.entry);
  if (report.largest) over('最大分包 largestChunk', report.largest.gzipKb, budget.largestChunk);
  over('全部 JS totalJs', report.totalGzipKb, budget.totalJs);
  report.ok = report.problems.length === 0;
  return report;
}

export function renderWebSizeReport(report: WebSizeReport, budget: Record<keyof typeof WEB_SIZE_BUDGET_KB, number> = WEB_SIZE_BUDGET_KB): string {
  const kb = (n: number) => `${n.toFixed(1)} KB`;
  const lines = [`前端包体积（gzip 后）：入口 ${report.entry ? kb(report.entry.gzipKb) : '—'} / 预算 ${budget.entry} KB · 最大分包 ${report.largest ? `${report.largest.name} ${kb(report.largest.gzipKb)}` : '—'} / 预算 ${budget.largestChunk} KB · 全部 JS ${kb(report.totalGzipKb)} / 预算 ${budget.totalJs} KB`];
  if (report.problems.length) lines.push(...report.problems.map(p => `  ✗ ${p}`));
  else lines.push('  ✓ 都在预算内');
  return lines.join('\n');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const report = checkWebSize();
  console.log(renderWebSizeReport(report));
  process.exit(report.ok ? 0 : 1);
}
