import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'http';
import { readFileSync } from 'fs';
import { join, resolve } from 'path';
import { parseSkillMd } from '../skill-resolver.js';
import { SKILLS_ROOT, NODE_22, PUBLIC_IP, runScript, listen, close, tempDir, makeProxy, makeSentinel } from './helpers/script-harness.js';

/**
 * web-digest 技能脚本的黑盒测试（把脚本当进程跑）。
 * 2026-12-21 补：它和其他自己发请求的技能一样走代理（读与 http_fetch 同一份设置）、跳转逐站查地址——
 * 此前是直连，跳转交给底层自动跟随：一个公开网页只要把请求引到另一个本机端口，脚本就会跟过去。
 */

const SCRIPT = resolve(SKILLS_ROOT, 'web-digest/scripts/main.mjs');
const SKILL_DIR = resolve(SKILLS_ROOT, 'web-digest');
const ARTICLE = `<html><head><title>摘要测试页</title></head><body><nav>菜单</nav><article><h1>标题一</h1>
<p>${'这是正文内容，足够长以通过正文阈值。'.repeat(40)}</p></article></body></html>`;

const hits = new Map<string, number>();
const siteServer: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
  const u = new URL(req.url ?? '/', 'http://x');
  hits.set(u.pathname, (hits.get(u.pathname) ?? 0) + 1);
  if (u.pathname === '/ok' || u.pathname === '/second') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(ARTICLE);
  } else if (u.pathname === '/hop-ok') {
    res.writeHead(302, { location: '/ok' }); res.end();
  } else if (u.pathname === '/hop-out') {
    res.writeHead(302, { location: u.searchParams.get('to') ?? '/' }); res.end();
  } else if (u.pathname === '/loop') {
    res.writeHead(302, { location: '/loop' }); res.end();
  } else if (u.pathname === '/json') {
    res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"a":1}');
  } else {
    res.writeHead(404); res.end();
  }
});
const proxy = makeProxy((_u, res) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(ARTICLE); });
const sentinel = makeSentinel();
let site = '';
let sentinelBase = '';
let proxyBase = '';
let out: ReturnType<typeof tempDir>;

beforeAll(async () => {
  site = await listen(siteServer);
  sentinelBase = await listen(sentinel.server);
  proxyBase = await listen(proxy.server);
  out = tempDir('coral-web-digest-');
});
afterAll(async () => {
  await close(siteServer);
  await close(proxy.server);
  await close(sentinel.server);
  out.cleanup();
});

describe('web-digest 脚本 · 抓取与合并', () => {
  it('抓到正文并写出摘要文件：pages_ok = 1，md_path 在指定的输出目录里，正文里有标题和来源', async () => {
    const r = await runScript(SCRIPT, { urls: [`${site}/ok`] }, { CORAL_OUTPUT_DIR: out.dir });
    expect(r.ok).toBe(true);
    expect(r.pages_ok).toBe(1);
    expect(r.pages_failed).toBe(0);
    expect(r.md_path.startsWith(out.dir)).toBe(true);
    const md = readFileSync(r.md_path, 'utf-8');
    expect(md).toContain('标题一');
    expect(md).toContain(`来源: ${site}/ok`);
    expect(md).not.toContain('菜单');
  });

  it('单个 url 也认（urls / url 两种写法）', async () => {
    const r = await runScript(SCRIPT, { url: `${site}/ok` }, { CORAL_OUTPUT_DIR: out.dir });
    expect(r.pages_ok).toBe(1);
  });

  it('404 与非 HTML 的页面记进 failures，不影响其余页面', async () => {
    const r = await runScript(SCRIPT, { urls: [`${site}/missing`, `${site}/json`, `${site}/second`] }, { CORAL_OUTPUT_DIR: out.dir });
    expect(r.pages_ok).toBe(1);
    expect(r.pages_failed).toBe(2);
    expect(r.failures.map((f: any) => f.error).join(' | ')).toContain('HTTP 404');
    expect(r.failures.map((f: any) => f.error).join(' | ')).toContain('非 HTML 内容');
  });

  it('缺少 urls → 如实报错', async () => {
    const r = await runScript(SCRIPT, {}, { CORAL_OUTPUT_DIR: out.dir });
    expect(r).toEqual({ ok: false, error: '缺少 urls' });
  });
});

describe('web-digest 脚本 · 跳转的每一站都查地址', () => {
  it('同一主机端口的跳转照常跟随', async () => {
    const r = await runScript(SCRIPT, { urls: [`${site}/hop-ok`] }, { CORAL_OUTPUT_DIR: out.dir });
    expect(r.pages_ok).toBe(1);
    expect(r.pages_failed).toBe(0);
  });

  it('跳到另一个本机端口 → 不跟随：记进 failures 并说明原因；哨兵一个请求都没收到', async () => {
    sentinel.state.hits = 0;
    const r = await runScript(SCRIPT, { urls: [`${site}/hop-out?to=${encodeURIComponent(`${sentinelBase}/secret`)}`] }, { CORAL_OUTPUT_DIR: out.dir });
    expect(r.pages_ok).toBe(0);
    expect(r.pages_failed).toBe(1);
    expect(r.failures[0].error).toContain('属于本机');
    expect(r.failures[0].error).toContain('不跟随');
    expect(sentinel.state.hits).toBe(0);
  });

  it('重定向超过 5 跳 → 记进 failures', async () => {
    const r = await runScript(SCRIPT, { urls: [`${site}/loop`] }, { CORAL_OUTPUT_DIR: out.dir });
    expect(r.pages_failed).toBe(1);
    expect(r.failures[0].error).toContain('重定向超过 5 跳');
  });

  it('一个页面被拦不影响其余页面：另一页照常抓到', async () => {
    const r = await runScript(SCRIPT, { urls: [`${site}/hop-out?to=${encodeURIComponent('http://10.0.0.5/admin')}`, `${site}/ok`] }, { CORAL_OUTPUT_DIR: out.dir });
    expect(r.pages_ok).toBe(1);
    expect(r.pages_failed).toBe(1);
    expect(r.failures[0].error).toContain('内网');
  });
});

describe.skipIf(!NODE_22)('web-digest 脚本 · 走代理（与 http_fetch 同一份设置）', () => {
  it('配置了 CORAL_HTTP_PROXY → 公网地址的请求交给代理（代理收到完整网址），正文照常抽出来', async () => {
    proxy.log.length = 0;
    const r = await runScript(SCRIPT, { urls: [`http://${PUBLIC_IP}/page?x=1`] }, { CORAL_OUTPUT_DIR: out.dir, CORAL_HTTP_PROXY: proxyBase });
    expect(r.pages_ok).toBe(1);
    expect(readFileSync(r.md_path, 'utf-8')).toContain('标题一');
    expect(proxy.log).toEqual([`GET http://${PUBLIC_IP}/page?x=1`]);
  });

  it('配置了代理、目标是本机 → 直连，代理什么都收不到（放行本地服务是为了读自己机器上的页面）', async () => {
    proxy.log.length = 0;
    const r = await runScript(SCRIPT, { urls: [`${site}/ok`] }, { CORAL_OUTPUT_DIR: out.dir, CORAL_HTTP_PROXY: proxyBase });
    expect(r.pages_ok).toBe(1);
    expect(proxy.log).toEqual([]);
  });
});

describe('web-digest 清单与脚本对得上', () => {
  const manifest = parseSkillMd(SKILL_DIR);

  it('是脚本类技能，脚本入口就是被测的这份', () => {
    expect(manifest?.executionMode).toBe('script');
    expect(resolve(SKILL_DIR, manifest?.scriptEntry ?? '')).toBe(SCRIPT);
  });

  it('清单里写的每个入参，脚本都真的读', () => {
    const script = readFileSync(SCRIPT, 'utf-8');
    const declared = Object.keys(manifest?.inputSchema?.properties ?? {});
    expect(declared.length).toBeGreaterThan(0);
    for (const key of declared) expect(script, key).toContain(`input.${key}`);
  });
});
