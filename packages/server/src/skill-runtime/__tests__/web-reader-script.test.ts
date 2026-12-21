import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'http';
import { spawn } from 'child_process';
import { readFileSync } from 'fs';
import { resolve, sep } from 'path';
import { parseSkillMd } from '../skill-resolver.js';

/**
 * web-reader 技能脚本的黑盒测试：按 SKILL.md 写的契约逐条核对（把脚本当进程跑，喂 stdin、读 stdout）。
 * 背景：说明书写着"分类错误 + 重试 + 超时 + 截断 + 桌面 UA"，脚本却一直是最初的简版——
 * 模型拿到的永远是裸错误字符串 `fetch failed`（实测该技能 56% 的调用失败，且调用方在盲目重试）。
 *
 * 2026-12-21 补两组：
 *  · 跳转的每一站都查地址——公开网页可以把人引到本机接口，入参检查看不到这一跳
 *  · 走代理——平台把代理设置递给了脚本，脚本却一直是直连：同一个网址 http_fetch 抓得到、web-reader 抓不到
 *
 * 网络全部落在回环地址的桩上；预加载夹具 fixtures/loopback-only-fetch.cjs 把内置 fetch 封成"只许打回环地址"，
 * 万一某条路漏出去也发不到真实网络。跑脚本的子进程不继承宿主的代理设置（用例自己设）。
 */

const SCRIPT = resolve(__dirname, '../../../../../skills/web-reader/scripts/main.mjs');
const SKILL_DIR = resolve(__dirname, '../../../../../skills/web-reader');
const NET_GUARD = resolve(__dirname, 'fixtures/loopback-only-fetch.cjs').split(sep).join('/');
const UNDICI_GUARD = resolve(__dirname, 'fixtures/undici-no-direct.cjs').split(sep).join('/');
const ARTICLE = `<html><head><title>测试文章</title></head><body><nav>菜单</nav><article><h1>标题一</h1>
<p>${'这是正文内容，足够长以通过正文阈值。'.repeat(60)}</p></article></body></html>`;
/** 文档专用的公网地址段（192.0.2.0/24）：守卫按公网处理、请求会交给代理桩；万一哪条路漏出去直连，这个地址在公网上也到不了任何真实主机 */
const PUBLIC_IP = '192.0.2.1';

let server: Server;
let base = '';
let hits = new Map<string, number>();
let sentinel: Server;
let sentinelBase = '';
let sentinelHits = 0;
let proxy: Server;
let proxyBase = '';
let proxyLog: string[] = [];

beforeAll(async () => {
  server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const u = new URL(req.url ?? '/', 'http://x');
    const path = u.pathname;
    hits.set(path, (hits.get(path) ?? 0) + 1);
    if (path === '/ok' || path === '/flaky' && (hits.get(path) ?? 0) >= 2) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(ARTICLE);
    } else if (path === '/flaky') {
      res.writeHead(503); res.end('later');
    } else if (path === '/degraded') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<html><body><p>没有正文容器的页面，只是一段散落的文字。</p></body></html>');
    } else if (path === '/blocked') {
      res.writeHead(403); res.end('denied');
    } else if (path === '/missing') {
      res.writeHead(404); res.end('gone');
    } else if (path === '/ua') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<article><p>UA=${String(req.headers['user-agent'] ?? '')}</p></article>`);
    } else if (path === '/down') {
      req.socket.destroy();
    } else if (path === '/slow') {
      setTimeout(() => { res.writeHead(200); res.end(ARTICLE); }, 2500);
    } else if (path === '/hop-ok') {
      res.writeHead(302, { location: '/ok' }); res.end();
    } else if (path === '/hop-blocked') {
      res.writeHead(302, { location: '/blocked' }); res.end();
    } else if (path === '/loop') {
      res.writeHead(302, { location: '/loop' }); res.end();
    } else if (path === '/hop-out') {
      res.writeHead(302, { location: u.searchParams.get('to') ?? '/' }); res.end();
    } else if (path === '/hop-scheme') {
      res.writeHead(302, { location: 'ftp://127.0.0.1/x' }); res.end();
    } else if (path === '/hop-bad') {
      res.writeHead(302, { location: 'http://[::1' }); res.end();   // 跳转地址本身解析不了
    } else if (path === '/nolocation') {
      res.writeHead(302); res.end();
    } else {
      res.writeHead(404); res.end();
    }
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  // 另一个本机端口上的"哨兵"：跳转要是不被拦，它会收到请求
  sentinel = createServer((_req: IncomingMessage, res: ServerResponse) => { sentinelHits++; res.writeHead(200); res.end('secret'); });
  await new Promise<void>(r => sentinel.listen(0, '127.0.0.1', () => r()));
  sentinelBase = `http://127.0.0.1:${(sentinel.address() as { port: number }).port}`;

  // 代理桩：记下请求行（走代理时这里是完整网址）；/redir 让它跳到哨兵那儿去，/hop 跳到 to 参数给的地址
  proxy = createServer((req: IncomingMessage, res: ServerResponse) => {
    proxyLog.push(`${req.method} ${req.url}`);
    const u = new URL(req.url ?? '/', 'http://x');
    if (u.pathname === '/redir') { res.writeHead(302, { location: `${sentinelBase}/secret` }); res.end(); return; }
    if (u.pathname === '/hop') { res.writeHead(302, { location: u.searchParams.get('to') ?? '/' }); res.end(); return; }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(ARTICLE);
  });
  await new Promise<void>(r => proxy.listen(0, '127.0.0.1', () => r()));
  proxyBase = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
});
afterAll(async () => {
  for (const s of [server, sentinel, proxy]) await new Promise<void>(r => s.close(() => r()));
});

const PROXY_KEYS = ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'ALL_PROXY', 'all_proxy', 'CORAL_HTTP_PROXY', 'NO_PROXY', 'no_proxy'];
/** 跑脚本用的环境：不继承宿主的代理设置（用例自己设），并预加载"只许打回环地址"的夹具 */
function scriptEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const k of PROXY_KEYS) delete env[k];
  Object.assign(env, extra);
  env.NODE_OPTIONS = [process.env.NODE_OPTIONS, `--require "${NET_GUARD}"`, `--require "${UNDICI_GUARD}"`].filter(Boolean).join(' ');
  return Object.fromEntries(Object.entries(env).filter((pair): pair is [string, string] => pair[1] !== undefined));
}

/** 跑一次技能脚本：stdin 喂 {input}，返回 stdout 解析出的 JSON */
function run(input: Record<string, unknown>, extraEnv: Record<string, string> = {}): Promise<any> {
  return new Promise((resolveRun, reject) => {
    const child = spawn(process.execPath, [SCRIPT], { stdio: ['pipe', 'pipe', 'pipe'], env: scriptEnv(extraEnv) });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error(`脚本超时\n${stderr}`)); }, 20_000);
    child.stdout.on('data', d => (stdout += d));
    child.stderr.on('data', d => (stderr += d));
    child.on('close', code => {
      clearTimeout(timer);
      try { resolveRun(JSON.parse(stdout.trim())); } catch { reject(new Error(`stdout 不是 JSON（退出码 ${code}）: ${stdout.slice(0, 200)}\n${stderr.slice(0, 400)}`)); }
    });
    child.on('error', reject);
    child.stdin.end(JSON.stringify({ input }));
  });
}

describe('web-reader 脚本 · 成功路径', () => {
  it('抓到正文容器：title / content（Markdown）/ extraction=readable；默认不带 links', async () => {
    const r = await run({ url: `${base}/ok` });
    expect(r.error).toBeUndefined();
    expect(r.title).toBe('测试文章');
    expect(r.content).toContain('# 标题一');
    expect(r.content).toContain('这是正文内容');
    expect(r.content).not.toContain('菜单');
    expect(r.extraction).toBe('readable');
    expect(r.truncated).toBe(false);
    expect(r.total_chars).toBe(r.content.length);
    expect(r.links).toBeUndefined();
  });

  it('include_links=true 带出外链', async () => {
    const r = await run({ url: `${base}/ok`, include_links: true });
    expect(Array.isArray(r.links)).toBe(true);
  });

  it('max_chars 截断：truncated=true 且 total_chars 是完整长度', async () => {
    const full = await run({ url: `${base}/ok` });
    const r = await run({ url: `${base}/ok`, max_chars: 500 });
    expect(r.content.length).toBe(500);
    expect(r.truncated).toBe(true);
    expect(r.total_chars).toBe(full.total_chars);
  });

  it('抓取成功但没有正文容器 → 降级为去标签文本，extraction=raw，不报错', async () => {
    const r = await run({ url: `${base}/degraded` });
    expect(r.error).toBeUndefined();
    expect(r.extraction).toBe('raw');
    expect(r.content).toContain('没有正文容器的页面');
    expect(r.content).not.toContain('<p>');
  });

  it('默认桌面浏览器 UA；user_agent 可覆盖', async () => {
    const r = await run({ url: `${base}/ua` });
    expect(r.content).toContain('UA=Mozilla/5.0');
    const custom = await run({ url: `${base}/ua`, user_agent: 'coral-test/1.0' });
    expect(custom.content).toContain('UA=coral-test/1.0');
  });
});

describe('web-reader 脚本 · 失败是一行带类型的说明', () => {
  it('整个返回值只有 error 一个键（技能执行器据此判定为逻辑失败）', async () => {
    for (const path of ['/blocked', '/missing', '/down']) {
      const r = await run({ url: `${base}${path}`, retries: 0 });
      expect(Object.keys(r), path).toEqual(['error']);
      expect(typeof r.error, path).toBe('string');
      expect(r.error, path).toMatch(/^\[[a-z_4-5]+\] /);
    }
  });

  it('403 → [blocked]，明说不要重打同一地址；只请求了一次', async () => {
    hits.set('/blocked', 0);
    const r = await run({ url: `${base}/blocked` });
    expect(r.error).toContain('[blocked]');
    expect(r.error).toContain('不要重打同一 URL');
    expect(hits.get('/blocked')).toBe(1);
  });

  it('404 → [http_4xx]，不重试', async () => {
    hits.set('/missing', 0);
    const r = await run({ url: `${base}/missing` });
    expect(r.error).toContain('[http_4xx]');
    expect(r.error).toContain('勿重试');
    expect(hits.get('/missing')).toBe(1);
  });

  it('5xx → 内部退避重试，救回后正常返回（调用方看不到这次失败）', async () => {
    hits.set('/flaky', 0);
    const r = await run({ url: `${base}/flaky`, retries: 2 });
    expect(r.error).toBeUndefined();
    expect(r.extraction).toBe('readable');
    expect(hits.get('/flaky')).toBe(2);
  });

  it('连接被对端直接断开 → [network_error]，带重试次数提示', async () => {
    const r = await run({ url: `${base}/down`, retries: 0 });
    expect(r.error).toContain('[network_error]');
    expect(r.error).toContain('最多再调 1 次');
  });

  it('timeout_ms 生效：慢响应 → [timeout]，不会拖到脚本被杀', async () => {
    const started = Date.now();
    const r = await run({ url: `${base}/slow`, timeout_ms: 1000, retries: 0 });
    expect(Date.now() - started).toBeLessThan(5000);
    expect(r.error).toContain('[timeout]');
    expect(r.error).toContain('1000ms');
  }, 15_000);

  it('retries=0 时不重试 5xx', async () => {
    hits.set('/missing', 0);
    await run({ url: `${base}/missing`, retries: 0 });
    expect(hits.get('/missing')).toBe(1);
  });

  it('无效输入与越界参数：不是网址 → [bad_url]；timeout_ms 超出范围被夹到 [1s, 35s]', async () => {
    expect((await run({ url: 'not a url' })).error).toContain('[bad_url]');
    // 给 50 毫秒：被夹到下限 1000ms（慢响应要 2.5 秒）→ 仍然超时，说明里写的是夹后的值
    const tooSmall = await run({ url: `${base}/slow`, timeout_ms: 50, retries: 0 });
    expect(tooSmall.error).toContain('1000ms');
    // 给 44 秒：被夹到上限 35000ms，不会撞上脚本的 45 秒总超时
    const tooBig = await run({ url: `${base}/ok`, timeout_ms: 44_000 });
    expect(tooBig.extraction).toBe('readable');
  }, 15_000);
});

describe('web-reader 脚本 · 跳转的每一站都查地址', () => {
  it('同一主机端口的跳转照常跟随（/hop-ok → /ok）', async () => {
    hits.set('/ok', 0);
    const r = await run({ url: `${base}/hop-ok`, retries: 0 });
    expect(r.error).toBeUndefined();
    expect(r.title).toBe('测试文章');
    expect(hits.get('/ok')).toBe(1);
  });

  it('跳到另一个本机端口 → 不跟随：[blocked]，哨兵一个请求都没收到', async () => {
    sentinelHits = 0;
    const r = await run({ url: `${base}/hop-out?to=${encodeURIComponent(`${sentinelBase}/secret`)}`, retries: 0 });
    expect(Object.keys(r)).toEqual(['error']);
    expect(r.error).toContain('[blocked]');
    expect(r.error).toContain('本机');
    expect(r.error).toContain('不要重打同一 URL');
    expect(sentinelHits).toBe(0);
  });

  it('跳到内网地址 → 不跟随，说明是内网', async () => {
    const r = await run({ url: `${base}/hop-out?to=${encodeURIComponent('http://10.0.0.5/admin')}`, retries: 0 });
    expect(r.error).toContain('[blocked]');
    expect(r.error).toContain('内网');
    expect(r.error).toContain('10.0.0.5');
  });

  it('跳到非 http(s) 的地址 → 不跟随', async () => {
    const r = await run({ url: `${base}/hop-scheme`, retries: 0 });
    expect(r.error).toContain('[blocked]');
    expect(r.error).toContain('不是 http(s)');
  });

  it('被拦下的跳转不重试（retries 给了也不重试）', async () => {
    hits.set('/hop-out', 0);
    await run({ url: `${base}/hop-out?to=${encodeURIComponent('http://10.0.0.5/admin')}`, retries: 3 });
    expect(hits.get('/hop-out')).toBe(1);
  });

  it('重定向超过 5 跳 → 按 4xx 报错、不重试，不无限跟随', async () => {
    hits.set('/loop', 0);
    const started = Date.now();
    const r = await run({ url: `${base}/loop` });   // 默认会重试 2 次：超过上限不算可重试
    expect(Date.now() - started).toBeLessThan(5000);
    expect(r.error).toMatch(/^\[http_4xx\] /);
    expect(r.error).toContain('重定向超过 5 跳');
    expect(hits.get('/loop')).toBe(6);   // 第一次 + 跟了 5 跳
  }, 15_000);

  it('跳转地址本身不合法 → [bad_url]，说清是跳转地址的问题；只请求了一次', async () => {
    hits.set('/hop-bad', 0);
    const r = await run({ url: `${base}/hop-bad` });
    expect(r.error).toMatch(/^\[bad_url\] /);
    expect(r.error).toContain('跳转地址无效');
    expect(hits.get('/hop-bad')).toBe(1);
  });

  it('3xx 却没给跳转地址 → 按 HTTP 状态报错', async () => {
    const r = await run({ url: `${base}/nolocation`, retries: 0 });
    expect(r.error).toMatch(/^\[http_4xx\] /);
    expect(r.error).toContain('没有给出跳转地址');
  });

  it('跳转之后的失败照常分类：/hop-blocked → /blocked → [blocked]，不重试', async () => {
    hits.set('/blocked', 0);
    const r = await run({ url: `${base}/hop-blocked`, retries: 2 });
    expect(r.error).toContain('[blocked]');
    expect(hits.get('/blocked')).toBe(1);
  });
});

describe.skipIf(Number(process.versions.node.split('.')[0]) < 22)('web-reader 脚本 · 走代理（与 http_fetch 同一份设置）', () => {
  it('前提：代理桩是个真的 HTTP 服务，请求行里带完整网址时也能正常应答', async () => {
    proxyLog = [];
    const res = await fetch(`${proxyBase}/anything`);
    expect(res.status).toBe(200);
    expect(proxyLog).toEqual(['GET /anything']);
  });

  it('配置了 CORAL_HTTP_PROXY → 公网地址的请求交给代理（代理收到的是完整网址），正文照常抽出来', async () => {
    proxyLog = [];
    const r = await run({ url: `http://${PUBLIC_IP}/page?x=1`, retries: 0 }, { CORAL_HTTP_PROXY: proxyBase });
    expect(r.error).toBeUndefined();
    expect(r.title).toBe('测试文章');
    expect(r.extraction).toBe('readable');
    expect(proxyLog).toEqual([`GET http://${PUBLIC_IP}/page?x=1`]);
  });

  it('代理地址写在 HTTPS_PROXY 里也认', async () => {
    proxyLog = [];
    const r = await run({ url: `http://${PUBLIC_IP}/page`, retries: 0 }, { HTTPS_PROXY: proxyBase });
    expect(r.title).toBe('测试文章');
    expect(proxyLog).toEqual([`GET http://${PUBLIC_IP}/page`]);
  });

  it('配置了代理、但目标是本机 → 直连，代理什么都收不到（放行本地服务是为了读自己机器上的页面）', async () => {
    proxyLog = [];
    const r = await run({ url: `${base}/ok`, retries: 0 }, { CORAL_HTTP_PROXY: proxyBase });
    expect(r.title).toBe('测试文章');
    expect(proxyLog).toEqual([]);
  });

  it('经代理抓到的页面又要跳到本机 → 同样不跟随', async () => {
    proxyLog = [];
    sentinelHits = 0;
    const r = await run({ url: `http://${PUBLIC_IP}/redir`, retries: 0 }, { CORAL_HTTP_PROXY: proxyBase });
    expect(r.error).toContain('[blocked]');
    expect(proxyLog).toEqual([`GET http://${PUBLIC_IP}/redir`]);
    expect(sentinelHits).toBe(0);
  });

  it('经代理、跳转到另一个公网地址 → 照常跟随，第二跳也交给代理', async () => {
    proxyLog = [];
    const r = await run({ url: `http://${PUBLIC_IP}/hop?to=${encodeURIComponent(`http://1.1.1.1/ok`)}`, retries: 0 }, { CORAL_HTTP_PROXY: proxyBase });
    expect(r.title).toBe('测试文章');
    expect(proxyLog).toEqual([`GET http://${PUBLIC_IP}/hop?to=${encodeURIComponent(`http://1.1.1.1/ok`)}`, 'GET http://1.1.1.1/ok']);
  });
});

describe('web-reader 脚本 · 代理用不上时如实说', () => {
  it('代理地址不合法 → 照常直连；连接失败的说明里写明"本次是直连"', async () => {
    const r = await run({ url: `${base}/down`, retries: 0 }, { CORAL_HTTP_PROXY: 'not a url' });
    expect(r.error).toContain('[network_error]');
    expect(r.error).toContain('代理地址不合法');
    expect(r.error).toContain('本次是直连');
  });

  it('不是网络类的失败（403）不带这句', async () => {
    const r = await run({ url: `${base}/blocked`, retries: 0 }, { CORAL_HTTP_PROXY: 'not a url' });
    expect(r.error).toContain('[blocked]');
    expect(r.error).not.toContain('本次是直连');
  });

  it('代理地址不合法不影响抓取：能抓到的照常抓到', async () => {
    const r = await run({ url: `${base}/ok`, retries: 0 }, { CORAL_HTTP_PROXY: 'not a url' });
    expect(r.title).toBe('测试文章');
  });
});

describe('web-reader 清单与脚本对得上（模型看得到的部分）', () => {
  const manifest = parseSkillMd(SKILL_DIR);

  it('前提：清单读得出来', () => {
    expect(manifest?.name).toBe('web-reader');
  });

  it('简介是"备用工具"的定位：先说 http_fetch 够用，再说什么时候才用本技能', () => {
    const d = manifest!.description;
    expect(d).toContain('http_fetch already returns readable text');
    expect(d).toContain('http_fetch got 403');
    expect(d).not.toContain('Use when the user gives a URL');      // 不再是"给了网址就用我"
    expect(d).not.toContain('unlike raw http_fetch');              // 不再贬低 http_fetch
    expect(d).not.toContain('retryable flag');                     // 脚本没有这个标记
  });

  it('简介不超过工具定义的裁剪上限（1024 字符），结尾的话不会被截掉', () => {
    expect(manifest!.description.length).toBeLessThanOrEqual(1024);
    expect(manifest!.description).toContain('blind-retrying blocked URLs');
  });

  it('出错格式写得和脚本给的一样：一行字符串', () => {
    const error = manifest!.outputSchema?.properties?.error;
    expect(error?.type).toBe('string');
    expect(String(error?.description)).toContain("one line");
  });

  it('声明了"会带回外部内容"：读过的网页写进记忆时按外部来源记录', () => {
    expect(manifest!.bringsExternalContent).toBe(true);
  });

  it('清单里写的每个入参，脚本都真的读', () => {
    const script = readFileSync(SCRIPT, 'utf-8');
    const declared = Object.keys(manifest!.inputSchema?.properties ?? {});
    expect(declared.length).toBeGreaterThan(0);
    for (const key of declared) expect(script, key).toContain(`input.${key}`);
  });
});
