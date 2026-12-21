import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { parseSkillMd } from '../skill-resolver.js';
import { SKILLS_ROOT, NODE_22, PUBLIC_IP, runScript, listen, close, tempDir, makeProxy, makeSentinel } from './helpers/script-harness.js';

/**
 * github-repo-report 技能脚本的黑盒测试（把脚本当进程跑）。2026-12-21 补：
 * 它访问的是写死的代码托管平台接口，此前直连——现在和其他自己发请求的技能一样读与 http_fetch 同一份代理设置、跳转逐站查地址。
 *
 * 接口地址在真实运行里固定是 https 的公开接口，本机的代理桩不会说 TLS，所以分两种测法：
 *  · 解析与写报告：把接口地址指到回环地址上的代理桩能直接应答的地方（CORAL_TEST_GITHUB_API_BASE——测试专用，平台拉起脚本时不传）
 *  · 真实默认地址：只验证"请求确实交给了代理"（代理桩收到 CONNECT）与失败时的如实报错
 */

const SCRIPT = resolve(SKILLS_ROOT, 'github-repo-report/scripts/main.mjs');
const SKILL_DIR = resolve(SKILLS_ROOT, 'github-repo-report');
const REPO_JSON = { full_name: 'o/r', description: '演示仓库', stargazers_count: 5, forks_count: 1, open_issues_count: 0, language: 'TypeScript', license: { spdx_id: 'MIT' }, pushed_at: '2026-12-01T00:00:00Z', html_url: 'https://example.invalid/o/r' };
const COMMITS_JSON = [
  { commit: { message: 'fix: 修了一处\n正文第二行', author: { name: '甲', date: '2026-12-01T00:00:00Z' } } },
  { commit: { message: 'feat: 加了功能', author: { name: '乙', date: '2026-11-30T00:00:00Z' } } },
];
const RELEASES_JSON = [{ tag_name: 'v1.0.0', published_at: '2026-11-01T00:00:00Z', name: '首个版本' }];

let mode: 'ok' | 'redirect' | 'http-error' = 'ok';
const proxy = makeProxy((u, res) => {
  if (mode === 'redirect') { res.writeHead(302, { location: `${sentinelBase}/secret` }); res.end(); return; }
  if (mode === 'http-error') { res.writeHead(404, { 'content-type': 'application/json' }); res.end('{"message":"Not Found"}'); return; }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(u.pathname.endsWith('/commits') ? COMMITS_JSON : u.pathname.endsWith('/releases') ? RELEASES_JSON : REPO_JSON));
});
const sentinel = makeSentinel();
let proxyBase = '';
let sentinelBase = '';
let out: ReturnType<typeof tempDir>;
/** 测试专用：接口地址指到文档专用的公网地址段上——请求会交给代理桩 */
const TEST_BASE = { CORAL_TEST_GITHUB_API_BASE: `http://${PUBLIC_IP}` };

beforeAll(async () => {
  proxyBase = await listen(proxy.server);
  sentinelBase = await listen(sentinel.server);
  out = tempDir('coral-github-report-');
});
afterAll(async () => {
  await close(proxy.server); await close(sentinel.server);
  out.cleanup();
});

describe.skipIf(!NODE_22)('github-repo-report 脚本 · 走代理（与 http_fetch 同一份设置）', () => {
  it('配置了代理 → 三次接口调用都交给代理，报告文件写出', async () => {
    mode = 'ok';
    proxy.log.length = 0;
    const r = await runScript(SCRIPT, { repo: 'o/r' }, { ...TEST_BASE, CORAL_OUTPUT_DIR: out.dir, CORAL_HTTP_PROXY: proxyBase });
    expect(r.ok).toBe(true);
    expect(r.stars).toBe(5);
    expect(r.commits).toBe(2);
    // 先取仓库信息，再并行取提交与发版（后两条谁先到不一定）
    expect(proxy.log).toHaveLength(3);
    expect(proxy.log[0]).toBe(`GET http://${PUBLIC_IP}/repos/o/r`);
    expect([...proxy.log.slice(1)].sort()).toEqual([
      `GET http://${PUBLIC_IP}/repos/o/r/commits?per_page=10`,
      `GET http://${PUBLIC_IP}/repos/o/r/releases?per_page=5`,
    ].sort());
    const md = readFileSync(r.md_path, 'utf-8');
    expect(md).toContain('o/r 仓库报告');
    expect(md).toContain('Stars: 5');
    expect(md).toContain('fix: 修了一处');       // 提交说明只取第一行
    expect(md).not.toContain('正文第二行');
    expect(md).toContain('v1.0.0');
  });

  it('仓库标识里的网址前缀和 .git 后缀会被去掉', async () => {
    mode = 'ok';
    proxy.log.length = 0;
    const r = await runScript(SCRIPT, { repo: 'https://github.com/o/r.git' }, { ...TEST_BASE, CORAL_OUTPUT_DIR: out.dir, CORAL_HTTP_PROXY: proxyBase });
    expect(r.ok).toBe(true);
    expect(proxy.log[0]).toBe(`GET http://${PUBLIC_IP}/repos/o/r`);
  });

  it('接口 404 → 如实报错', async () => {
    mode = 'http-error';
    try {
      const r = await runScript(SCRIPT, { repo: 'o/r' }, { ...TEST_BASE, CORAL_OUTPUT_DIR: out.dir, CORAL_HTTP_PROXY: proxyBase });
      expect(r.ok).toBe(false);
      expect(r.error).toContain('GitHub API 失败');
      expect(r.error).toContain('HTTP 404');
    } finally { mode = 'ok'; }
  });

  it('接口要跳到本机 → 不跟随，如实报错；哨兵一个请求都没收到', async () => {
    mode = 'redirect';
    sentinel.state.hits = 0;
    proxy.log.length = 0;
    try {
      const r = await runScript(SCRIPT, { repo: 'o/r' }, { ...TEST_BASE, CORAL_OUTPUT_DIR: out.dir, CORAL_HTTP_PROXY: proxyBase });
      expect(r.ok).toBe(false);
      expect(r.error).toContain('属于本机');
      expect(r.error).toContain('不跟随');
      expect(proxy.log).toHaveLength(1);
      expect(sentinel.state.hits).toBe(0);
    } finally { mode = 'ok'; }
  });

  it('真实默认地址是 https 的公开接口：配置代理后代理桩收到的是 CONNECT 请求；桩不会说 TLS → 如实报错', async () => {
    proxy.connects.length = 0;
    const r = await runScript(SCRIPT, { repo: 'o/r' }, { CORAL_OUTPUT_DIR: out.dir, CORAL_HTTP_PROXY: proxyBase });
    expect(proxy.connects).toContain('api.github.com:443');
    expect(r.ok).toBe(false);
    expect(r.error).toContain('GitHub API 失败');
  });
});

describe('github-repo-report 脚本 · 入参', () => {
  it('无效的仓库标识 → 如实报错，不发请求', async () => {
    proxy.log.length = 0;
    const r = await runScript(SCRIPT, { repo: 'not a repo' }, { ...TEST_BASE, CORAL_OUTPUT_DIR: out.dir, CORAL_HTTP_PROXY: proxyBase });
    expect(r.ok).toBe(false);
    expect(r.error).toContain('无效仓库标识');
    expect(proxy.log).toEqual([]);
  });
});

describe('github-repo-report 清单与脚本对得上', () => {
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
