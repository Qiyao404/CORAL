#!/usr/bin/env node
/**
 * M4-2 web-digest：抓取一个或多个 URL 的正文，产出合并的 Markdown 摘要文件。
 * 零 npm 依赖（正文抽取用 _lib/readability.mjs；进度协议用 _lib/coral-progress.mjs）。
 *
 * 联网方式与其他自己发请求的技能一致（_lib/proxy-fetch.mjs）：读与 http_fetch 同一份代理设置；
 * 跳转逐站查地址——入参网址由技能执行器检查过，但"公开网页把请求引到本机接口"这一跳它看不到。
 * 此前是直连、跳转交给底层自动跟随。
 */
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { emitProgress, emitLog, emitArtifact } from '../../_lib/coral-progress.mjs';
import { extractReadable } from '../../_lib/readability.mjs';
import { createProxyFetch, followRedirects, followRefusalText } from '../../_lib/proxy-fetch.mjs';

// 代理要在发第一个请求之前定好；收尾时要关掉（见文件末尾），不然连接会拖住进程不让它退出
const proxy = await createProxyFetch();

const stdin = await new Promise(resolve => {
  let data = '';
  process.stdin.on('data', c => (data += c));
  process.stdin.on('end', () => resolve(data));
});
const payload = JSON.parse(stdin || '{}');
const input = payload.input ?? payload; // 协议契约：{input, context} 包装（兼容裸输入）

async function main() {
  const urls = (Array.isArray(input.urls) ? input.urls : input.url ? [input.url] : [])
    .map(String).filter(u => /^https?:\/\//.test(u));

  if (urls.length === 0) {
    emitLog('缺少 urls（至少一个 http(s) 地址）', 'error');
    return { ok: false, error: '缺少 urls' };
  }

  const outDir = process.env.CORAL_OUTPUT_DIR || join(dirname(fileURLToPath(import.meta.url)), '..', 'output');
  const { mkdirSync, writeFileSync } = await import('node:fs');
  mkdirSync(outDir, { recursive: true });

  emitProgress('init', `开始抓取 ${urls.length} 个页面`, { percent: 5, total: urls.length });

  const sections = [];
  const failures = [];
  for (let i = 0; i < urls.length; i++) {
    const url = urls[i];
    emitProgress('fetch', `[${i + 1}/${urls.length}] ${url.slice(0, 60)}`, { percent: 10 + Math.floor(80 * (i / urls.length)), step: i + 1, total: urls.length });
    try {
      // 该走代理的走代理通道，本机 / 内网地址直连（代理没生效时就是普通的直连）
      const r = await followRedirects(proxy.request, url, { headers: { 'User-Agent': 'CORAL-Agent/2.0 web-digest' }, signal: AbortSignal.timeout(30000) });
      if (r.refused) throw new Error(`${followRefusalText(r.refused)} — 不跟随`);
      const res = r.response;
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const ct = res.headers.get('content-type') ?? '';
      if (!ct.includes('html')) throw new Error(`非 HTML 内容（${ct.split(';')[0]}）— 跳过`);
      const html = await res.text();
      const article = extractReadable(html);
      sections.push(`## ${(article.title || url)}\n\n来源: ${url}\n\n${(article.content || '').slice(0, 20000)}`);
    } catch (err) {
      failures.push({ url, error: String(err?.message ?? err) });
      emitLog(`抓取失败 ${url}: ${err?.message ?? err}`, 'warn');
    }
  }

  emitProgress('write', '合并写入 Markdown', { percent: 95 });
  const ts = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
  const path = join(outDir, `web-digest_${ts}.md`);
  const body = [
    `# Web Digest（${new Date().toLocaleString('zh-CN')}）`,
    '',
    ...sections,
    failures.length ? `\n---\n# 抓取失败（${failures.length}）\n${failures.map(f => `- ${f.url}: ${f.error}`).join('\n')}` : '',
  ].join('\n\n');
  writeFileSync(path, body, 'utf-8');
  emitArtifact(`web-digest_${ts}.md`, path, 'markdown', { preview: sections.map(s => s.split('\n')[0]).join(' / ').slice(0, 200) });
  emitProgress('done', '完成', { percent: 100 });

  return {
    ok: failures.length === urls.length ? false : true,
    md_path: path,
    pages_ok: sections.length,
    pages_failed: failures.length,
    failures,
  };
}

try {
  console.log(JSON.stringify(await main(), null, 2));
} finally {
  // 写完输出再关代理通道，然后自然退出
  await proxy.close().catch(() => {});
}
