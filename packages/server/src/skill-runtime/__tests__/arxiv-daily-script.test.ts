import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { parseSkillMd } from '../skill-resolver.js';
import { SKILLS_ROOT, NODE_22, runScript, listen, close, tempDir, makeProxy, makeSentinel } from './helpers/script-harness.js';

/**
 * arxiv-daily 技能脚本的黑盒测试（把脚本当进程跑）。2026-12-21 补：
 * 它访问的是写死的论文接口，此前直连——现在和其他自己发请求的技能一样读与 http_fetch 同一份代理设置、跳转逐站查地址。
 * 接口地址是写死的公网域名（http）：测试里经回环地址上的代理桩应答（走代理时请求先到代理）。
 */

const SCRIPT = resolve(SKILLS_ROOT, 'arxiv-daily/scripts/main.mjs');
const SKILL_DIR = resolve(SKILLS_ROOT, 'arxiv-daily');
const ATOM = `<?xml version="1.0" encoding="UTF-8"?><feed xmlns="http://www.w3.org/2005/Atom">
<entry><id>http://arxiv.org/abs/2401.00001v1</id><published>2026-12-20T00:00:00Z</published><title>标题 &amp; 一</title><summary>摘要一</summary><author><name>甲</name></author></entry>
<entry><id>http://arxiv.org/abs/2401.00002v1</id><published>2026-12-19T00:00:00Z</published><title>标题二</title><summary>摘要二</summary><author><name>乙</name></author></entry>
</feed>`;

let mode: 'ok' | 'redirect' | 'http-error' = 'ok';
const proxy = makeProxy((_u, res) => {
  if (mode === 'redirect') { res.writeHead(302, { location: `${sentinelBase}/secret` }); res.end(); return; }
  if (mode === 'http-error') { res.writeHead(503); res.end(); return; }
  res.writeHead(200, { 'content-type': 'application/atom+xml; charset=utf-8' }); res.end(ATOM);
});
const sentinel = makeSentinel();
let proxyBase = '';
let sentinelBase = '';
let out: ReturnType<typeof tempDir>;

beforeAll(async () => {
  proxyBase = await listen(proxy.server);
  sentinelBase = await listen(sentinel.server);
  out = tempDir('coral-arxiv-daily-');
});
afterAll(async () => {
  await close(proxy.server); await close(sentinel.server);
  out.cleanup();
});

describe.skipIf(!NODE_22)('arxiv-daily 脚本 · 走代理（与 http_fetch 同一份设置）', () => {
  it('配置了代理 → 请求交给代理（代理收到完整网址），解析条目并写出文件', async () => {
    mode = 'ok';
    proxy.log.length = 0;
    const r = await runScript(SCRIPT, { category: 'cs.AI', max: 10 }, { CORAL_OUTPUT_DIR: out.dir, CORAL_HTTP_PROXY: proxyBase });
    expect(r.ok).toBe(true);
    expect(r.count).toBe(2);
    expect(r.category).toBe('cs.AI');
    expect(proxy.log).toHaveLength(1);
    expect(proxy.log[0].startsWith('GET http://export.arxiv.org/api/query?')).toBe(true);
    const md = readFileSync(r.md_path, 'utf-8');
    expect(md).toContain('标题 & 一');   // 实体解码照常
    expect(md).toContain('arXiv cs.AI 每日速览');
  });

  it('category / max 两个入参真的进了请求网址', async () => {
    proxy.log.length = 0;
    const r = await runScript(SCRIPT, { category: 'cs.LG', max: 3 }, { CORAL_OUTPUT_DIR: out.dir, CORAL_HTTP_PROXY: proxyBase });
    expect(r.ok).toBe(true);
    expect(proxy.log[0]).toContain('search_query=cat:cs.LG');
    expect(proxy.log[0]).toContain('max_results=3');
  });

  it('接口要跳到本机 → 不跟随，如实报错；哨兵一个请求都没收到', async () => {
    mode = 'redirect';
    sentinel.state.hits = 0;
    proxy.log.length = 0;
    try {
      const r = await runScript(SCRIPT, { category: 'cs.AI' }, { CORAL_OUTPUT_DIR: out.dir, CORAL_HTTP_PROXY: proxyBase });
      expect(r.ok).toBe(false);
      expect(r.error).toContain('arXiv API 失败');
      expect(r.error).toContain('属于本机');
      expect(r.error).toContain('不跟随');
      expect(proxy.log).toHaveLength(1);
      expect(sentinel.state.hits).toBe(0);
    } finally { mode = 'ok'; }
  });

  it('接口 5xx → 如实报错', async () => {
    mode = 'http-error';
    try {
      const r = await runScript(SCRIPT, {}, { CORAL_OUTPUT_DIR: out.dir, CORAL_HTTP_PROXY: proxyBase });
      expect(r.ok).toBe(false);
      expect(r.error).toContain('HTTP 503');
    } finally { mode = 'ok'; }
  });
});

describe('arxiv-daily 脚本 · 没有代理可用时', () => {
  it('连不上接口（夹具拦着外网）→ 如实报错，不卡死、不崩溃', async () => {
    const started = Date.now();
    const r = await runScript(SCRIPT, { category: 'cs.AI' }, { CORAL_OUTPUT_DIR: out.dir });
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(r.ok).toBe(false);
    expect(r.error).toContain('arXiv API 失败');
  }, 15_000);
});

describe('arxiv-daily 清单与脚本对得上', () => {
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
