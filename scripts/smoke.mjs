#!/usr/bin/env node
/**
 * 真实入口路径冒烟：node scripts/smoke.mjs
 *
 * 把"真实构建出来的服务"起起来（临时数据目录、随机端口、演示模式——不连真模型、不花额度、不碰真实数据），
 * 照新用户首装的路径走一遍：健康检查 → 首页与静态资源 → 建工作区 → 跑一个演示任务 → 事件序列 → 自我标记守卫 → 文档上传与预览。
 *
 * 为什么要有它：单测全绿、服务却起不来的事出过两回（启动目录不对导致首页 404；接口没锁）——
 * 都是把真服务起起来才发现的。演示模式的模型回答是固定脚本，事件序列可以直接当期望值。
 *
 * 退出码：0 = 全部通过；1 = 有没通过的；2 = 服务没起来。
 * 调试时可设 SMOKE_SERVER_CWD 改服务的工作目录（比如故意从仓库根启动，验证"首页 404"会被这里抓到）。
 */
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER_DIR = path.join(ROOT, 'packages', 'server');
const VERSION = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
const PORT = 3900 + Math.floor(Math.random() * 100);
const BASE = `http://127.0.0.1:${PORT}`;
const tmp = mkdtempSync(path.join(tmpdir(), 'coral-smoke-'));
const wsDir = path.join(tmp, 'project');
mkdirSync(wsDir, { recursive: true });

const env = {
  ...process.env, PORT: String(PORT), HOST: '127.0.0.1',
  DATABASE_PATH: path.join(tmp, 'coral.db'), MEMORY_DIR: path.join(tmp, 'memory'),
  CORAL_DEMO_MODE: '1',
  // 服务从 packages/server 起动，技能目录默认按"当前目录下的 skills"找会落空：指回仓库根的 skills（文档读写助手在里面）
  SKILLS_DIR: path.join(ROOT, 'skills'),
  // 默认模型配置指向占位地址：演示模式下不会真调，万一调了也只会连到本机一个必然拒连的端口
  LLM_BASE_URL: 'http://127.0.0.1:1/v1', LLM_MODEL: 'smoke-placeholder', LLM_API_KEY: 'smoke-placeholder', LLM_PROFILE_NAME: '冒烟占位',
};
for (const k of ['CORAL_HTTP_PROXY', 'HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'ALL_PROXY', 'all_proxy']) delete env[k];

// 工作目录必须是 packages/server：静态目录按"当前工作目录下的 public"找（从仓库根启动会首页 404）。
// 入口脚本用绝对路径——这样"工作目录不对"只影响静态目录的查找，正是这里要抓的那类问题
const child = spawn(process.execPath, [path.join(SERVER_DIR, 'dist', 'index.js')], { cwd: process.env.SMOKE_SERVER_CWD || SERVER_DIR, env, stdio: ['ignore', 'pipe', 'pipe'] });
let log = '';
child.stdout.on('data', d => { log += d; });
child.stderr.on('data', d => { log += d; });

const sleep = ms => new Promise(r => setTimeout(r, ms));
const results = [];
const check = (name, ok, detail = '') => { results.push(Boolean(ok)); console.log(`${ok ? '[PASS]' : '[FAIL]'} ${name}${detail ? ` — ${detail}` : ''}`); };
const req = async (method, urlPath, body, headers = {}) => {
  const data = body === undefined ? undefined : JSON.stringify(body);
  const res = await fetch(`${BASE}${urlPath}`, { method, headers: { ...(data ? { 'content-type': 'application/json' } : {}), ...headers }, body: data });
  let json = null;
  try { json = await res.json(); } catch { /* 不是 JSON */ }
  return { status: res.status, json };
};

let exitCode = 0;
try {
  let up = false;
  for (let i = 0; i < 150 && !up; i++) {
    try { up = (await req('GET', '/api/health')).status === 200; } catch { await sleep(200); }
    if (child.exitCode !== null) break; // 进程已经退出：不用再等满 30 秒
  }
  if (!up) {
    console.log('[FAIL] 服务在 30 秒内没有起来');
    console.log(log.slice(-2000));
    exitCode = 2;
  } else {
    // 1. 健康检查：版本号与 package.json 一致
    const health = await req('GET', '/api/health');
    check('健康检查：200，平台名与版本号对得上', health.status === 200 && health.json?.status === 'healthy' && health.json?.version === VERSION, `version=${health.json?.version}`);

    // 2. 首页与静态资源（演示模式不经过这里——这是"把真服务起起来"才查得出的那类问题）
    const index = await fetch(`${BASE}/`);
    const html = await index.text();
    const contentType = index.headers.get('content-type') ?? '';
    check('首页：200，是 HTML，带应用的挂载点', index.status === 200 && contentType.includes('text/html') && /id="root"/.test(html), `${index.status} ${contentType}`);
    const asset = /src="(\/assets\/[^"]+\.js)"/.exec(html)?.[1];
    const assetRes = asset ? await fetch(`${BASE}${asset}`) : null;
    check('入口脚本：首页引用的 JS 能取到', Boolean(asset) && assetRes?.status === 200 && (assetRes?.headers.get('content-type') ?? '').includes('javascript'), asset ?? '首页没找到脚本引用');
    const spa = await fetch(`${BASE}/settings`);
    check('前端路由回退：/settings 也回首页（不是 404）', spa.status === 200 && (spa.headers.get('content-type') ?? '').includes('text/html'), String(spa.status));
    const notFound = await req('GET', '/api/no-such-endpoint');
    check('接口 404 的样子：JSON、带 error', notFound.status === 404 && typeof notFound.json?.error === 'string', String(notFound.status));

    // 3. 演示模式生效（不连真模型）
    const config = await req('GET', '/api/config');
    check('演示模式：已启用（模型调用全部走固定脚本）', config.json?.demoMode === true, `demoMode=${config.json?.demoMode}`);

    // 4. 建工作区 → 跑一个演示任务
    const ws = await req('POST', '/api/workspaces', { name: '冒烟项目', dir: wsDir, permission: 'auto' });
    check('建工作区：201', ws.status === 201 && Boolean(ws.json?.id), String(ws.status));
    const started = await req('POST', '/api/runs', { goal: '冒烟：把一句话整理成三条要点', workspaceId: ws.json?.id });
    check('发起任务：带回 runId', Boolean(started.json?.runId ?? started.json?.id), String(started.status));
    const runId = started.json?.runId ?? started.json?.id;

    let run = null;
    for (let i = 0; i < 300 && runId; i++) {
      run = (await req('GET', `/api/runs/${runId}`)).json?.run ?? (await req('GET', `/api/runs/${runId}`)).json;
      if (run && ['completed', 'failed', 'cancelled'].includes(run.status)) break;
      await sleep(200);
    }
    check('演示任务跑到终态：completed', run?.status === 'completed', `status=${run?.status} end_reason=${run?.end_reason}`);
    check('回答带 mock 标记（演示模式不冒充真实模型输出）', String(run?.final_content ?? '').includes('[Demo'), String(run?.final_content ?? '').slice(0, 40));

    // 5. 事件序列：按第一次出现的先后排
    const events = (await req('GET', `/api/runs/${runId}/events`)).json;
    const list = Array.isArray(events) ? events : (events?.events ?? events?.items ?? []);
    const types = list.map(e => e.type ?? e);
    const firstIndex = type => types.indexOf(type);
    const expectedOrder = ['run.created', 'run.started', 'run.startup_snapshot', 'loop.system_prompt', 'loop.step_started', 'run.completed'];
    const positions = expectedOrder.map(firstIndex);
    const ordered = positions.every((p, i) => p >= 0 && (i === 0 || p > positions[i - 1]));
    check('事件序列：创建 → 开工 → 启动快照 → 系统提示哈希 → 第一步 → 完成', ordered, ordered ? `${types.length} 条事件` : `${expectedOrder.join(' → ')}（实际位置 ${positions.join(',')}）`);

    // 6. 自我标记守卫：运行时自己发的写请求一律拒
    const stamped = await req('POST', '/api/llm/configs', { name: 'x', baseUrl: 'http://127.0.0.1:1/v1', model: 'm' }, { 'x-coral-self': 'anything' });
    check('带自我标记的写请求 → 403 + SELF_REQUEST_BLOCKED', stamped.status === 403 && stamped.json?.code === 'SELF_REQUEST_BLOCKED', `${stamped.status} ${stamped.json?.code ?? ''}`);
    const plain = await req('GET', '/api/health', undefined, { 'x-coral-self': 'anything' });
    check('带自我标记的读请求照常放行', plain.status === 200, String(plain.status));

    // 7. 触发器护栏经过真实服务：建一个带单轮时限的触发器、查执行记录
    const trig = await req('POST', '/api/triggers', { name: '冒烟触发器', kind: 'webhook', action: { goal: 'x' }, maxDurationMin: 30 });
    check('触发器：带单轮时限创建（迁移 v8 的列在）', trig.status === 201 && trig.json?.schedule?.max_duration_min === 30, String(trig.status));
    const execs = await req('GET', `/api/triggers/${trig.json?.schedule?.id}/executions`);
    check('触发器：执行记录查得到（迁移 v8 的表在）', execs.status === 200 && Array.isArray(execs.json?.items), String(execs.status));
    await req('DELETE', `/api/triggers/${trig.json?.schedule?.id}`);

    // 8. 文档读写经过真实服务：上传 Excel / Word / GBK 文本后，预览接口回的是内容而不是"二进制"
    //    （样本由 scripts/make-doc-fixtures.py 现生成到临时目录：仓库不提交二进制文档样本；演示模式下模型不调工具，工具本身的读写由单测和 bench-docs.mts 盯着）
    const fixtures = path.join(tmp, 'fixtures');
    const gen = spawnSync(process.platform === 'win32' ? 'python' : 'python3', [path.join(ROOT, 'scripts', 'make-doc-fixtures.py'), fixtures], { encoding: 'utf-8', shell: process.platform === 'win32', env: { ...process.env, PYTHONUTF8: '1' } });
    if (gen.status !== 0) {
      check('文档样本：生成成功（文档读写工具需要 Python ≥3.9）', false, (gen.stderr || gen.stdout || '').slice(0, 120));
    } else {
    check('文档样本：生成成功', true, '12 份');
    const upload = name => req('POST', `/api/workspaces/${ws.json?.id}/files`, { path: name, content: readFileSync(path.join(fixtures, name)).toString('base64'), encoding: 'base64' });
    const preview = async name => (await req('GET', `/api/workspaces/${ws.json?.id}/preview?path=${encodeURIComponent(name)}`)).json;
    check('上传 Excel（base64 通道）：201', (await upload('sales.xlsx')).status === 201);
    const xlsx = await preview('sales.xlsx');
    check('Excel 预览：回表格内容（每张表一张，不是"二进制"）', xlsx?.kind === 'text' && String(xlsx.content).includes('| 门店 | 营收 | 日期 |'), `kind=${xlsx?.kind}`);
    await upload('report.docx');
    const docx = await preview('report.docx');
    check('Word 预览：回标题层级与表格', docx?.kind === 'text' && String(docx.content).includes('# 2026 年第四季度经营简报') && String(docx.content).includes('| 地区 | 营收（万元） | 同比 |'), `kind=${docx?.kind}`);
    await upload('gbk_sales.csv');
    const gbk = await preview('gbk_sales.csv');
    check('GBK 文本预览：不再乱码，并标出编码', gbk?.kind === 'text' && gbk?.encoding === 'gb18030' && String(gbk.content).includes('城东店,128.5'), `encoding=${gbk?.encoding}`);
    }
  }
} finally {
  child.kill();
  await sleep(800);
  try { rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }); } catch { /* Windows 上偶发占用：留给系统清理临时目录 */ }
  const passed = results.filter(Boolean).length;
  console.log(`\n冒烟结果：${passed}/${results.length} 通过（Node ${process.version}，端口 ${PORT}）`);
  process.exit(exitCode || (passed === results.length ? 0 : 1));
}
