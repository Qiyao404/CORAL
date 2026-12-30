/**
 * 第三批的真页面截图（2026-12-30）：回环桩模型 + 副本里真实构建的服务（临时数据目录、随机端口）+ 无头 Edge。
 *   A. 任务执行中发一句补充 → 三按钮的选择条；点"打断并补充" → 对话里的"任务中途补充"气泡、"结果未知"的工具卡、
 *      输入框旁的"任务中途换模型"下拉；任务结束后气泡还在。
 *   B. 工具调用在途时把服务杀掉再起 → 启动收尸报"结果未知" → 卡片上标出来。
 *   C. 回答模式：输入框旁的选择控件（默认详细 → 切到快速）；快速模式的任务标题行有"快速回答"的标记。
 *   node scripts/screenshots-scenarios.mjs <截图目录> <zh|en>   （在仓库根运行；截的是 packages/server/dist + public 这一份，先 npm run build）
 * 不动真实数据目录、不碰真实模型与密钥；结束停掉自己起的进程、删临时目录。
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const [shotDir, lang] = process.argv.slice(2);
const REPO = path.resolve(import.meta.dirname, '..');
const SERVER_DIR = path.join(REPO, 'packages', 'server');
const STUB_PORT = 4460 + Math.floor(Math.random() * 30);
const PORT = 4500 + Math.floor(Math.random() * 99);
const DEBUG_PORT = 9370 + Math.floor(Math.random() * 20);
const BASE = `http://127.0.0.1:${PORT}`;
const LOCALE = { zh: 'zh-CN', en: 'en-US' }[lang];
const TEXT = { zh: '先别继续，改成只讲规则', en: 'Stop — just the rules from here' }[lang];
const INTERRUPT_LABEL = { zh: '打断并补充', en: 'Interrupt & add' }[lang];
const tmp = mkdtempSync(path.join(tmpdir(), 'coral-shots-b3-'));
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const children = [];
const start = (cmd, args, opts = {}) => { const c = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, ...opts }); children.push(c); return c; };
const stopTree = (c) => { if (c.exitCode !== null) return; try { spawnSync('taskkill', ['/PID', String(c.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); } catch { /* */ } };

mkdirSync(shotDir, { recursive: true });
const stub = start(process.execPath, [path.join(import.meta.dirname, 'stub-llm-screenshots.mjs'), String(STUB_PORT), '14000']);
stub.stdout.on('data', () => {});
stub.stderr.on('data', d => process.stderr.write(String(d)));
await sleep(600);

const env = {
  ...process.env, PORT: String(PORT), HOST: '127.0.0.1', CORAL_HTTP_PROXY: '', MEMORY_DISTILL: 'false',
  DATABASE_PATH: path.join(tmp, 'coral.db'), MEMORY_DIR: path.join(tmp, 'memory'), SKILLS_DIR: path.join(tmp, 'skills'),
  LLM_BASE_URL: `http://127.0.0.1:${STUB_PORT}/v1`, LLM_MODEL: 'stub-model', LLM_API_KEY: 'shots-placeholder', LLM_PROFILE_NAME: '截图桩',
};
for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'ALL_PROXY', 'all_proxy']) delete env[k];
mkdirSync(env.SKILLS_DIR, { recursive: true });
let server = null;
const startServer = () => { server = start(process.execPath, [path.join(SERVER_DIR, 'dist', 'index.js')], { cwd: SERVER_DIR, env }); };
const waitHealthy = async () => { for (let i = 0; i < 150; i++) { try { if ((await fetch(`${BASE}/api/health`)).ok) return; } catch { /* */ } await sleep(300); } throw new Error('服务没起来'); };
startServer();

const browserPath = ['C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].find(existsSync);
const profile = mkdtempSync(path.join(tmpdir(), 'coral-shots-b3-profile-'));
const browser = start(browserPath, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', `--lang=${LOCALE}`, '--window-size=1440,900',
  '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows',
  `--remote-debugging-port=${DEBUG_PORT}`, `--user-data-dir=${profile}`, 'about:blank',
]);
browser.stderr.on('data', () => {});

async function connect() {
  let targets = null;
  for (let i = 0; i < 100 && !targets; i++) { try { targets = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`)).json(); } catch { await sleep(200); } }
  const page = targets.find(t => t.type === 'page');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let seq = 0;
  const pending = new Map();
  ws.onmessage = (ev) => { const msg = JSON.parse(ev.data); if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); } };
  const call = (method, params = {}) => new Promise((res) => { const id = ++seq; pending.set(id, res); ws.send(JSON.stringify({ id, method, params })); });
  const evaluate = async (expression) => (await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })).result?.result?.value;
  return { call, evaluate, close: () => ws.close() };
}
const shot = async (cdp, name) => {
  const r = await cdp.call('Page.captureScreenshot', { format: 'png' });
  writeFileSync(path.join(shotDir, name), Buffer.from(r.result.data, 'base64'));
  console.log(`  ✓ ${name}`);
};
const api = async (method, url, body) => { const r = await fetch(`${BASE}${url}`, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined }); return r.json(); };
const runStatus = async (id) => (await api('GET', `/api/runs/${id}`)).run?.status;
const waitStatus = async (id, statuses, ms = 60_000) => { const end = Date.now() + ms; while (Date.now() < end) { const s = await runStatus(id); if (statuses.includes(s)) return s; await sleep(300); } return runStatus(id); };
/** 在页面的输入框里打字并回车（走 React 的受控输入：原生 setter + input 事件 + 键盘事件） */
const TYPE_AND_SEND = `(() => { const area = document.querySelector('textarea'); if (!area) return 'no textarea';
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(area, ${JSON.stringify(TEXT)});
  area.dispatchEvent(new Event('input', { bubbles: true }));
  area.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  return 'sent'; })()`;
const CLICK = `(() => { const b = [...document.querySelectorAll('button')].find(x => x.textContent.trim() === ${JSON.stringify(INTERRUPT_LABEL)}); if (!b) return 'no button'; b.click(); return 'clicked'; })()`;

let exitCode = 0;
try {
  await waitHealthy();
  // 第二份模型配置：让"任务中途换模型"下拉有可选项
  await api('POST', '/api/llm/configs', { name: '备用（截图桩）', baseUrl: `http://127.0.0.1:${STUB_PORT}/v1`, model: 'stub-model-2', apiKey: 'shots-placeholder', setActive: false });
  const cdp = await connect();
  // 显式设定视口：无头窗口第二次启动时不一定按 --window-size 打开（英文那一轮截出来是 500×320 的小图）
  await cdp.call('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

  // ── A：执行中发补充 → 选择条 → 打断并补充 ──
  await cdp.call('Page.navigate', { url: `${BASE}/chat?new=1` });
  await sleep(1200);
  const a = await api('POST', '/api/runs', { goal: { zh: '整理这几种牌的规则并写一份对比', en: 'Compare the rules of these card games and write it up' }[lang], sessionId: `sess_b3_a_${lang}` });
  await cdp.call('Page.navigate', { url: `${BASE}/chat?session=sess_b3_a_${lang}&run=${a.runId}` });
  await waitStatus(a.runId, ['running'], 10_000);
  await sleep(3500); // 让主循环走到 agent_spawn 那张卡上
  await shot(cdp, `A0-${lang}-running-tool-card.png`);
  console.log('type+send:', await cdp.evaluate(TYPE_AND_SEND));
  await sleep(900);
  await shot(cdp, `A1-${lang}-running-choices.png`);
  console.log('click:', await cdp.evaluate(CLICK));
  await sleep(3000);
  await shot(cdp, `A2-${lang}-after-interrupt.png`);
  // 把"任务中途补充"的气泡滚进视野再截一张（上一张里页面跟着流式正文滚下去了，气泡在上方看不见）
  console.log('scroll to bubble:', await cdp.evaluate(`(() => { const el = document.querySelector('[data-testid="mid-run-inputs"]'); if (!el) return 'no bubble'; el.scrollIntoView({ block: 'center' }); return 'ok ' + el.getAttribute('data-delivered'); })()`));
  await sleep(700);
  await shot(cdp, `A2b-${lang}-mid-run-bubble.png`);
  await waitStatus(a.runId, ['completed', 'failed', 'cancelled']);
  await sleep(1200);
  await shot(cdp, `A3-${lang}-finished.png`);

  // ── B：工具在途时杀掉服务再起 → 启动收尸报"结果未知" ──
  const b = await api('POST', '/api/runs', { goal: { zh: '再派一个子任务，这次中途把服务停掉', en: 'Spawn one more subtask; the server will be stopped mid-call this time' }[lang], sessionId: `sess_b3_b_${lang}` });
  await sleep(4000); // 子代理在慢慢流：agent_spawn 这张卡在"执行中"
  stopTree(server);
  await sleep(1200);
  startServer();
  await waitHealthy(); // 启动收尸在这之前已经跑过：在途的调用被报成"结果未知"
  await cdp.call('Page.navigate', { url: `${BASE}/chat?session=sess_b3_b_${lang}&run=${b.runId}` });
  await sleep(2500);
  // 把所有折叠的"执行过程"都展开（页面上可能有不止一个折叠头），再确认"结果未知"这几个字真的显示出来了
  console.log('expand:', await cdp.evaluate(`(() => { const bs = [...document.querySelectorAll('button[aria-expanded="false"]')].filter(x => /次工具调用|tool call/.test(x.textContent)); bs.forEach(b => b.click()); return bs.length; })()`));
  await sleep(900);
  const label = { zh: '结果未知', en: 'outcome unknown' }[lang];
  const visible = await cdp.evaluate(`document.body.innerText.includes(${JSON.stringify(label)})`);
  console.log(`"结果未知"在页面上：${visible}`);
  if (!visible) { console.error('B 阶段：页面上没看到"结果未知"'); exitCode = 1; }
  const stray = await cdp.evaluate(`[...document.querySelectorAll('[role=status]')].some(e => /打断|Interrupted/.test(e.textContent))`);
  if (stray) { console.error('B 阶段：这页是新打开的，不该带着上一阶段的"已打断"提示'); exitCode = 1; }
  await shot(cdp, `B1-${lang}-outcome-unknown.png`);
  const status = await runStatus(b.runId);
  console.log(`B 阶段任务状态：${status}`);
  if (status !== 'failed') { console.error('B 阶段：收尸后任务应当是 failed'); exitCode = 1; }

  // ── C：回答模式——输入框旁的选择控件（默认详细 → 切到快速），快速模式的任务标题行有标记 ──
  await cdp.call('Page.navigate', { url: `${BASE}/chat?new=1` });
  await sleep(1200);
  const mode0 = await cdp.evaluate(`(() => { const s = document.querySelector('[data-testid="answer-mode"]'); return s ? s.value : 'missing'; })()`);
  console.log(`C 阶段：选择控件默认 = ${mode0}`);
  if (mode0 !== 'detailed') { console.error('C 阶段：默认应当是详细'); exitCode = 1; }
  await shot(cdp, `C0-${lang}-picker-detailed.png`);
  console.log('pick quick:', await cdp.evaluate(`(() => { const s = document.querySelector('[data-testid="answer-mode"]'); if (!s) return 'missing'; s.value = 'quick'; s.dispatchEvent(new Event('change', { bubbles: true })); return 'ok'; })()`));
  await sleep(500);
  await shot(cdp, `C1-${lang}-picker-quick.png`);
  const c = await api('POST', '/api/runs', { goal: { zh: '这两种牌的规则先简单说一下', en: 'Just the basics of these two card games' }[lang], sessionId: `sess_b3_c_${lang}`, answerMode: 'quick' });
  await cdp.call('Page.navigate', { url: `${BASE}/chat?session=sess_b3_c_${lang}&run=${c.runId}` });
  await sleep(2500);
  const badgeLabel = { zh: '快速回答', en: 'Quick answer' }[lang];
  const badge = await cdp.evaluate(`(() => { const el = document.querySelector('[data-testid="answer-mode-badge"]'); return el ? el.textContent : ''; })()`);
  console.log(`C 阶段：标题行标记 = ${badge}`);
  if (!badge.includes(badgeLabel)) { console.error('C 阶段：快速模式的任务标题行没有"快速回答"的标记'); exitCode = 1; }
  await shot(cdp, `C2-${lang}-quick-run-badge.png`);
  cdp.close();
} catch (err) {
  console.error(String(err?.stack ?? err));
  exitCode = 1;
} finally {
  for (const c of children) stopTree(c);
  await sleep(800);
  rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
}
process.exit(exitCode);
