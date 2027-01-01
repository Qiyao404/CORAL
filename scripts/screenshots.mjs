#!/usr/bin/env node
/**
 * 真实页面截图（一条命令）：起一个临时实例（演示模式、临时数据目录、临时端口）→ 种几条演示任务 →
 * 用本机已装的无头浏览器截关键页面（中英各一）→ 关实例、删临时目录。
 *
 * 为什么要有它：界面改了要在真实页面上确认版式（组件测试只管结构，看不出挤压）。以前每次临时手写脚本。
 *
 * 不装任何依赖：用的是本机已经装好的浏览器（Windows 上默认找 Edge，也可以用环境变量 CORAL_SCREENSHOT_BROWSER
 * 或 --browser 指到别的 Chromium 系浏览器）。所以不需要给仓库加开发依赖。
 *
 *   node scripts/screenshots.mjs                         默认 6 个页面 × 中英 = 12 张，存到 data/screenshots/<日期>/
 *   node scripts/screenshots.mjs --out docs/evidence/…   存到别处（进仓库的目录里只收不含私人内容的截图）
 *   node scripts/screenshots.mjs --pages dashboard,chat --lang zh
 *   node scripts/screenshots.mjs --list                  只列页面，不起实例
 *
 * 前提：先构建（npm run build）——截的是 packages/server/dist + packages/server/public 这一份。
 * 临时实例与冒烟脚本同一套隔离：环境变量先把数据目录、技能库、模型配置占住（config.ts 启动时会读仓库根的真实 .env）。
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER_DIR = path.join(ROOT, 'packages', 'server');

/** 页面清单：键 → 路由（根路径现在跳到新对话，工作台在自己的路径上） */
export const PAGES = {
  dashboard: '/dashboard',
  chat: '/chat',
  follow: '/follow',
  tasks: '/tasks',
  skills: '/skills',
  settings: '/settings',
  connectors: '/connectors',
  approvals: '/approvals',
};
const DEFAULT_PAGES = ['dashboard', 'chat', 'follow', 'skills', 'settings', 'connectors'];

/** 命令行参数（纯函数） */
export function parseArgs(argv) {
  const get = (flag) => { const i = argv.indexOf(flag); return i >= 0 ? argv[i + 1] : undefined; };
  const out = get('--out');
  const lang = (get('--lang') ?? 'zh,en').split(',').map(s => s.trim()).filter(s => s === 'zh' || s === 'en');
  const pages = (get('--pages') ?? DEFAULT_PAGES.join(',')).split(',').map(s => s.trim()).filter(Boolean);
  return {
    out: out ? path.resolve(ROOT, out) : path.join(ROOT, 'data', 'screenshots', new Date().toISOString().slice(0, 10)),
    lang: lang.length ? lang : ['zh', 'en'],
    pages,
    browser: get('--browser') ?? process.env.CORAL_SCREENSHOT_BROWSER,
    width: Number(get('--width') ?? 1440),
    height: Number(get('--height') ?? 900),
    list: argv.includes('--list'),
  };
}

/** 本机可用的无头浏览器：参数 / 环境变量指定 → 常见安装位置；都没有 → null */
export function findBrowser(explicit) {
  const candidates = explicit ? [explicit] : [
    process.env.CORAL_SCREENSHOT_BROWSER,
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  ].filter(Boolean);
  return candidates.find(p => existsSync(p)) ?? null;
}

/** 语言 → 浏览器界面的语言开关 + 截图文件名后缀 */
export const LOCALE = { zh: 'zh-CN', en: 'en-US' };

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function waitHealthy(base, child, timeoutMs = 30_000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (child.exitCode !== null) throw new Error(`临时实例提前退出（退出码 ${child.exitCode}）`);
    try {
      const r = await fetch(`${base}/api/health`);
      if (r.ok) return await r.json();
    } catch { /* 还没起来 */ }
    await sleep(300);
  }
  throw new Error('临时实例在限定时间内没有就绪');
}

/** 种几条演示任务（演示模式下模型返回模拟数据）：让对话页、控制台有东西可看 */
async function seedRuns(base, log) {
  const goals = ['整理一份本周工作小结的提纲', '把三份调研笔记的要点合成一张表'];
  for (const [i, goal] of goals.entries()) {
    try {
      const r = await fetch(`${base}/api/runs`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ goal, sessionId: `sess_shot_${i}` }),
      });
      const { runId } = await r.json();
      if (!runId) continue;
      // 等它到终态（最多 20 秒；到不了也不拦着——页面照样截）
      for (let k = 0; k < 80; k++) {
        await sleep(250);
        const d = await (await fetch(`${base}/api/runs/${runId}`)).json().catch(() => null);
        const status = d?.run?.status;
        if (status === 'completed' || status === 'failed' || status === 'cancelled') break;
      }
    } catch (err) { log(`种任务失败（不影响截图）：${err?.message ?? err}`); }
  }
}

function shootOnce(browser, url, file, { locale, width, height }) {
  const profile = mkdtempSync(path.join(tmpdir(), 'coral-shot-profile-'));
  const args = [
    '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check',
    `--lang=${locale}`, `--window-size=${width},${height}`, `--virtual-time-budget=8000`,
    `--user-data-dir=${profile}`, `--screenshot=${file}`, url,
  ];
  const r = spawnSync(browser, args, { stdio: 'ignore', windowsHide: true, timeout: 60_000 });
  // 无头浏览器退出后，它的崩溃报告进程（Crashpad）可能还在往临时目录里写：删不掉不等于没截到。
  // 多试几次；仍删不掉就留给系统清理临时目录，不让它把整轮截图带停。
  try { rmSync(profile, { recursive: true, force: true, maxRetries: 15, retryDelay: 300 }); } catch { /* 留给系统清理 */ }
  return r.status === 0 && existsSync(file);
}

/** 无头浏览器的一键截图时灵时不灵（实测 2027-01-01：同一页面连截 4 次，2 次不出文件、退出码却是 0）——没出文件就换一份干净的临时配置再试 */
function shoot(browser, url, file, opts) {
  const attempts = 6;
  for (let i = 0; i < attempts; i++) {
    rmSync(file, { force: true });
    if (shootOnce(browser, url, file, opts)) return true;
  }
  return false;
}

/** 收尾：把历次运行没删掉的临时配置目录（浏览器刚退出时还被它的崩溃报告进程占着）再扫一遍。只动本脚本命名的那一种，删不掉的留着下次。 */
async function sweepProfiles() {
  await sleep(1500);
  const dir = tmpdir();
  let removed = 0;
  for (const name of readdirSync(dir)) {
    if (!name.startsWith('coral-shot-profile-')) continue;
    try { rmSync(path.join(dir, name), { recursive: true, force: true, maxRetries: 3, retryDelay: 300 }); removed++; } catch { /* 还被占着，留给下次 */ }
  }
  if (removed) console.log(`  清掉了 ${removed} 个残留的临时配置目录`);
}

function stop(child) {
  if (child.exitCode !== null) return;
  if (process.platform === 'win32') {
    // 先按进程树强杀（服务自己起的子进程一并带走），再兜底
    try { spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); } catch { /* */ }
  }
  try { child.kill(); } catch { /* */ }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const unknown = opts.pages.filter(p => !PAGES[p]);
  if (unknown.length) { console.error(`没有这些页面：${unknown.join('、')}（可选：${Object.keys(PAGES).join(' / ')}）`); process.exit(2); }
  if (opts.list) { for (const p of opts.pages) console.log(`${p}\t${PAGES[p]}`); return; }
  const browser = findBrowser(opts.browser);
  if (!browser) { console.error('找不到可用的浏览器：用 --browser <路径> 或环境变量 CORAL_SCREENSHOT_BROWSER 指一个 Chromium 系浏览器'); process.exit(2); }
  const entry = path.join(SERVER_DIR, 'dist', 'index.js');
  const web = path.join(SERVER_DIR, 'public', 'index.html');
  if (!existsSync(entry) || !existsSync(web)) { console.error('还没有构建产物：先在仓库根目录跑 npm run build'); process.exit(2); }

  mkdirSync(opts.out, { recursive: true });
  const PORT = 4100 + Math.floor(Math.random() * 100);
  const BASE = `http://127.0.0.1:${PORT}`;
  const tmp = mkdtempSync(path.join(tmpdir(), 'coral-screenshots-'));
  // 与冒烟脚本同一套隔离：先占住数据目录 / 记忆目录 / 技能库 / 模型配置，代理清空
  const env = {
    ...process.env, PORT: String(PORT), HOST: '127.0.0.1', CORAL_DEMO_MODE: '1', CORAL_HTTP_PROXY: '',
    DATABASE_PATH: path.join(tmp, 'coral.db'), MEMORY_DIR: path.join(tmp, 'memory'), SKILLS_DIR: path.join(tmp, 'skills'),
    LLM_BASE_URL: 'http://127.0.0.1:1/v1', LLM_MODEL: 'screenshots-placeholder', LLM_API_KEY: 'screenshots-placeholder', LLM_PROFILE_NAME: '截图占位',
  };
  for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'ALL_PROXY', 'all_proxy']) delete env[k];
  mkdirSync(env.SKILLS_DIR, { recursive: true });
  const lines = [];
  const log = (s) => { lines.push(s); console.log(s); };
  const child = spawn(process.execPath, [entry], { cwd: SERVER_DIR, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let serverLog = '';
  child.stdout.on('data', d => { serverLog += d; });
  child.stderr.on('data', d => { serverLog += d; });
  const startedAt = Date.now();
  let ok = 0;
  try {
    const health = await waitHealthy(BASE, child);
    log(`临时实例就绪：${BASE}（版本 ${health.version}${health.build?.commit ? `，构建 ${health.build.commit}` : ''}）`);
    await seedRuns(BASE, log);
    for (const lang of opts.lang) {
      for (const page of opts.pages) {
        const file = path.join(opts.out, `${page}-${lang}.png`);
        const good = shoot(browser, `${BASE}${PAGES[page]}`, file, { locale: LOCALE[lang], width: opts.width, height: opts.height });
        if (good) { ok++; log(`  ✓ ${page}-${lang}.png`); } else log(`  ✗ ${page}-${lang}.png 没截到`);
      }
    }
  } catch (err) {
    console.error(err?.message ?? String(err));
  } finally {
    stop(child);
    await sleep(500);
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
    await sweepProfiles();
  }
  log(`截图 ${ok} / ${opts.pages.length * opts.lang.length}，存在 ${path.relative(ROOT, opts.out)}；用时 ${Math.round((Date.now() - startedAt) / 1000)} 秒；临时实例已停、临时目录已删。`);
  if (ok < opts.pages.length * opts.lang.length) {
    console.error('有页面没截到。临时实例日志的末尾：\n' + serverLog.split('\n').slice(-15).join('\n'));
    process.exit(1);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
