#!/usr/bin/env node
/**
 * M4-2 web-search：联网搜索 — 三级后端链，前两级可选、第三级免 key 保底。
 *  · Tavily：CORAL_TAVILY_API_KEY（注册免费额度，结果质量最好）
 *  · SearXNG：CORAL_SEARXNG_URL（自建实例，无限额）
 *  · 免 key 降级：360 搜索的网页版 → Bing RSS → DuckDuckGo Lite（无需任何配置；质量逊于
 *    前两者但"永远能用"——没有搜索能力的调研技能等于摆设）
 *    2026-12-21 的实测：必应的 RSS 对多词查询只按其中一两个词去搜（查"人工智能 可解释性 最新进展"
 *    回的是"人工"这个词的百科页）；DuckDuckGo Lite 的版式早就变了，原来的解析一条也认不出来。
 *    所以 360 排到必应前面（八类查询直连都返回对题结果），DuckDuckGo 的解析按现在的版式重写。
 *    抓的是公开的结果页：对方改版或拦截程序访问时，这一级解析不出结果，自动退到下一家。
 *
 * 入参与 SKILL.md 的 input_schema 一一对应（清单里写了的，这里就必须认）：
 *  · query / queries：一条搜索词，或 2-4 条一起提交（交叉验证少跑几趟）；两种写法可以同时给
 *  · max：每条查询取几条（1-10，默认 5）
 *  · site：只要这个站点的结果（查询词拼上 site:，返回后再按主机名筛一遍）
 *  · fetch：true 时把最靠前的 3 条结果的正文抓回来；抓不到的那一条如实标"未取正文"，不影响其余
 *
 * 联网方式：搜索后端与结果页都直连（2026-12-21 真实对照：经代理时搜索引擎回的是无关结果，而且更慢）。
 *
 * 抓结果页靠什么把守（出口清单 outbound-exits.ts 里登记在案）：
 *  结果里的网址来自搜索引擎、不是模型给的入参，技能执行器的入参网址检查看不到它——所以脚本自己查
 *  （_lib/outbound-guard.mjs，与平台那份同款规则）：本机 / 内网 / 链路本地地址不抓，每一跳重定向都查。
 */
import { emitProgress, emitLog } from '../../_lib/coral-progress.mjs';
import { extractReadable } from '../../_lib/readability.mjs';
import { checkDestination, CATEGORY_LABEL } from '../../_lib/outbound-guard.mjs';

// 时间预算：清单里的脚本级超时是 60 秒；被平台整个杀掉时模型只看到"超时"，已经搜到的也拿不到——
// 所以自己留余力，到点就停，手里有什么就返回什么
const TIME_BUDGET_MS = 60_000 - 8_000;
const MAX_QUERIES = 4;
const FETCH_TOP_N = 3;              // fetch: true 时抓最靠前的几条
const FETCH_CHARS = 1500;           // 每条正文最多带回多少字（核验数字够用；要整页用 web-reader）
const FETCH_TIMEOUT_MS = 12_000;
const FETCH_MAX_BYTES = 2_000_000;  // 再大的页面读到这么多就停
const MAX_REDIRECTS = 3;
const REDIRECT = new Set([301, 302, 303, 307, 308]);
const UA = { 'User-Agent': 'Mozilla/5.0 (compatible; CORAL-Agent/2.0; web-search)' };

const stdin = await new Promise(resolve => {
  let data = '';
  process.stdin.on('data', c => (data += c));
  process.stdin.on('end', () => resolve(data));
});
const payload = JSON.parse(stdin || '{}');
const input = payload.input ?? payload;

const deadline = Date.now() + TIME_BUDGET_MS;
const tavilyKey = process.env.CORAL_TAVILY_API_KEY;
const searxUrl = process.env.CORAL_SEARXNG_URL;
// 测试专用：把本机桩服务器放进"抓正文的放行名单"。平台拉起脚本时不传这个变量（sandbox-env.ts 的白名单里没有它），
// 所以真实运行里永远是"只抓公网"
const allowedHosts = String(process.env.CORAL_SEARCH_FETCH_ALLOWED_HOSTS ?? '').split(',').map(s => s.trim()).filter(Boolean);
// 同样是测试专用：把免 key 通道的两家指到本机桩（平台拉起脚本时不传，真实运行里永远是下面两个公网地址）
const SO360_BASE = String(process.env.CORAL_SEARCH_TEST_360_URL ?? 'https://www.so.com').replace(/\/+$/, '');
const DDG_BASE = String(process.env.CORAL_SEARCH_TEST_DDG_URL ?? 'https://lite.duckduckgo.com').replace(/\/+$/, '');

/** stdout 是技能的"返回值"通道：只在最后写一次 JSON；写完自然退出（管道上立刻 exit 可能把输出截掉） */
const out = value => process.stdout.write(JSON.stringify(value, null, 2));

// ── 入参 ────────────────────────────────────────────────────────────────────
const single = typeof input.query === 'string' ? input.query.trim() : '';
const batch = Array.isArray(input.queries)
  ? input.queries.filter(q => typeof q === 'string').map(q => q.trim()).filter(Boolean)
  : [];
// 两种写法合成一张单子：按提交顺序，重复的去掉
const queries = [...new Set([single, ...batch].filter(Boolean))];
const max = Math.min(Math.max(Number(input.max) || 5, 1), 10);
const wantFetch = input.fetch === true;

/** 限定站点：example.com / www.example.com / https://example.com/path 都归一成主机名；不像域名返回 null */
function normalizeSite(raw) {
  const text = String(raw ?? '').trim().toLowerCase();
  if (!text) return '';
  const host = text
    .replace(/^site:/, '')
    .replace(/^[a-z][a-z0-9+.-]*:\/\//, '')
    .replace(/^www\./, '')
    .split(/[/?#]/)[0]
    .replace(/:\d+$/, '')
    .replace(/\.+$/, '');
  const LABEL = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
  return host.includes('.') && host.split('.').every(part => LABEL.test(part)) ? host : null;
}
const site = normalizeSite(input.site);

// ── 搜索后端（每条查询走一遍后端链，第一个给出结果的后端胜出）────────────────
async function get(url, timeoutMs, init = {}) {
  const left = deadline - Date.now();
  if (left <= 0) throw new Error('时间预算用尽');
  return fetch(url, {
    ...init,
    headers: { ...UA, ...(init.headers ?? {}) },
    signal: AbortSignal.timeout(Math.min(timeoutMs, left)),
  });
}

async function tavilySearch(q) {
  const res = await get('https://api.tavily.com/search', 30000, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ api_key: tavilyKey, query: q, max_results: max, search_depth: 'basic' }),
  });
  if (!res.ok) throw new Error(`Tavily HTTP ${res.status}`);
  const d = await res.json();
  return (d.results ?? []).map(r => ({ title: r.title, url: r.url, snippet: (r.content ?? '').slice(0, 300) }));
}

async function searxngSearch(q) {
  const res = await get(`${searxUrl.replace(/\/+$/, '')}/search?q=${encodeURIComponent(q)}&format=json&language=zh-CN`, 30000);
  if (!res.ok) throw new Error(`SearXNG HTTP ${res.status}`);
  const d = await res.json();
  return (d.results ?? []).slice(0, max).map(r => ({ title: r.title, url: r.url, snippet: (r.content ?? '').slice(0, 300) }));
}

/** 免 key ①：360 搜索的网页版（纯 GET 结果页）。每条结果的真实网址在 data-mdurl 里，不用跟着跳转链接走；
 *  标题在 res-title 里的链接文字（带 <em> 高亮），摘要在 data-result-summary 里；广告位没有 data-mdurl */
async function so360Search(q) {
  const res = await get(`${SO360_BASE}/s?q=${encodeURIComponent(q)}`, 20000);
  if (!res.ok) throw new Error(`360 搜索 HTTP ${res.status}`);
  const html = await res.text();
  const items = [];
  const seen = new Set();
  for (const block of html.split(/<li class="res-list"/).slice(1)) {
    const url = block.match(/\bdata-mdurl="([^"]+)"/)?.[1]?.replace(/&amp;/g, '&').trim() ?? '';
    const title = decodeXml(block.match(/<h3[^>]*class="res-title[^"]*"[^>]*>[\s\S]*?<a[^>]*>([\s\S]*?)<\/a>/)?.[1]?.replace(/<[^>]+>/g, '') ?? '');
    if (!title || !/^https?:\/\//i.test(url) || seen.has(url)) continue;
    seen.add(url);
    items.push({ title, url, snippet: decodeXml(block.match(/<span data-result-summary>([\s\S]*?)<\/span>/)?.[1] ?? '').slice(0, 300) });
    if (items.length >= max) break;
  }
  if (items.length === 0) throw new Error('360 搜索未解析出结果');
  return items;
}

/** 免 key ②：Bing RSS（format=rss 无反爬，中文环境可用 cn.bing.com） */
async function bingRssSearch(q, host = 'cn.bing.com') {
  const res = await get(`https://${host}/search?format=rss&q=${encodeURIComponent(q)}&count=${max}`, 20000);
  if (!res.ok) throw new Error(`Bing RSS HTTP ${res.status}`);
  const xml = await res.text();
  // RSS item 的标题/链接/摘要用宽容正则抽（零依赖；feed 结构稳定）
  const items = [];
  const itemRe = /<item>([\s\S]*?)<\/item>/g;
  let m;
  while ((m = itemRe.exec(xml)) && items.length < max) {
    const block = m[1];
    const title = decodeXml(block.match(/<title>([\s\S]*?)<\/title>/)?.[1] ?? '');
    const link = block.match(/<link>([\s\S]*?)<\/link>/)?.[1]?.trim() ?? '';
    const desc = decodeXml(block.match(/<description>([\s\S]*?)<\/description>/)?.[1] ?? '');
    if (title && link) items.push({ title, url: link, snippet: desc.replace(/<[^>]+>/g, '').slice(0, 300) });
  }
  if (items.length === 0) throw new Error('Bing RSS 未解析出结果');
  return items;
}

/** 免 key ③：DuckDuckGo Lite HTML（纯 GET 页面）。
 *  版式（2026-12 实测）：<a rel="nofollow" href="//duckduckgo.com/l/?uddg=<编码后的真实网址>&rut=…" class='result-link'>标题</a>
 *  —— class 用的是单引号，链接是跳转链接；真实网址要从 uddg 参数里解出来 */
async function ddgLiteSearch(q) {
  const res = await get(`${DDG_BASE}/lite/?q=${encodeURIComponent(q)}`, 20000);
  if (!res.ok) throw new Error(`DuckDuckGo HTTP ${res.status}`);
  const html = await res.text();
  const items = [];
  const linkRe = /<a\b([^>]*)>([\s\S]*?)<\/a>/g;
  let m;
  while ((m = linkRe.exec(html)) && items.length < max) {
    const attrs = m[1];
    if (!/class=(["'])[^"']*result-link[^"']*\1/.test(attrs)) continue;
    const u = ddgRealUrl(attrs.match(/href=(["'])([^"']*)\1/)?.[2] ?? '');
    if (u) items.push({ title: decodeXml(m[2].replace(/<[^>]+>/g, '')), url: u, snippet: '' });
  }
  if (items.length === 0) throw new Error('DuckDuckGo 未解析出结果');
  return items;
}

/** DuckDuckGo 的跳转链接 → 真实网址；解不出来或是它自己的页面 → null */
function ddgRealUrl(href) {
  let u;
  try {
    u = new URL(href.replace(/&amp;/g, '&'), 'https://duckduckgo.com');
  } catch {
    return null;
  }
  if (u.hostname === 'duckduckgo.com' && u.pathname === '/l/') {
    const target = u.searchParams.get('uddg') ?? '';
    return /^https?:\/\//i.test(target) ? target : null;
  }
  return /^https?:$/.test(u.protocol) && !/(^|\.)duckduckgo\.com$/i.test(u.hostname) ? u.href : null;
}

function decodeXml(s) {
  return String(s ?? '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'").replace(/&amp;/g, '&').replace(/&nbsp;/g, ' ')
    .trim();
}

const isFree = name => name.startsWith('so360') || name.startsWith('bing') || name.startsWith('duckduckgo');

async function searchOne(rawQuery) {
  const q = site && !/\bsite:/i.test(rawQuery) ? `${rawQuery} site:${site}` : rawQuery;
  // Bing 主机按查询语言选：英文查询走 www.bing.com（cn 站会给词典页），中文走 cn.bing.com
  const isEnglishQuery = /^[\x00-\x7F\s]+$/.test(q);
  // 后端链：Tavily → SearXNG →（免 key）360 搜索 → Bing RSS → Bing RSS（另一个主机）→ DDG Lite
  const chain = [
    ...(tavilyKey ? [{ name: 'tavily', fn: () => tavilySearch(q) }] : []),
    ...(searxUrl ? [{ name: 'searxng', fn: () => searxngSearch(q) }] : []),
    { name: 'so360', fn: () => so360Search(q) },
    { name: 'bing-rss', fn: () => bingRssSearch(q, isEnglishQuery ? 'www.bing.com' : 'cn.bing.com') },
    { name: 'bing-rss-alt', fn: () => bingRssSearch(q, isEnglishQuery ? 'cn.bing.com' : 'www.bing.com') },
    { name: 'duckduckgo-lite', fn: () => ddgLiteSearch(q) },
  ];
  let lastErr = null;
  for (const backend of chain) {
    try {
      const results = await backend.fn();
      if (results.length > 0) {
        emitLog(`${q} → ${results.length} 条（${backend.name}）`);
        return { results, engine: backend.name };
      }
      lastErr = `${backend.name} 没有返回结果`;
    } catch (err) {
      lastErr = err?.message ?? String(err);
      emitLog(`后端 ${backend.name} 失败: ${lastErr}`, 'warn');
    }
    if (Date.now() > deadline) { lastErr = '时间预算用尽'; break; }
  }
  return { results: [], engine: null, error: lastErr };
}

// ── 抓正文 ──────────────────────────────────────────────────────────────────

/** 最多读 limit 字节就停（大页面 / 下载链接不把内存吃光）；按 UTF-8 解码 */
async function readCapped(body, limit) {
  if (!body) return '';
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  let text = '';
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const room = limit - received;
    text += decoder.decode(value.subarray(0, room), { stream: true });
    received += value.byteLength;
    if (received >= limit) { await reader.cancel().catch(() => {}); break; }
  }
  return text + decoder.decode();
}

/**
 * 抓一条结果的正文。任何失败都不抛：返回 note（"未取正文：原因"），调用方照常返回其余结果。
 * 每一跳重定向都先过目的地检查——能抓的页面完全可以把请求转到本机接口去。
 */
async function fetchArticle(firstUrl) {
  try {
    let url = firstUrl;
    let res = null;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      if (!/^https?:\/\//i.test(url)) return { note: '未取正文：不是网页地址' };
      const verdict = await checkDestination(url, { allowedHosts });
      if (!verdict.ok) {
        return { note: `未取正文：目标地址属于${CATEGORY_LABEL[verdict.category] ?? verdict.category}（${verdict.host}），联网工具默认不访问` };
      }
      try {
        res = await get(url, FETCH_TIMEOUT_MS, {
          redirect: 'manual',
          headers: { Accept: 'text/html,application/xhtml+xml', 'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8' },
        });
      } catch (err) {
        const msg = String(err?.message ?? '');
        const why = err?.name === 'TimeoutError' ? '请求超时' : msg === 'fetch failed' ? '连接失败' : (msg || '连接失败').slice(0, 80);
        return { note: `未取正文：${why}` };
      }
      if (REDIRECT.has(res.status)) {
        await res.body?.cancel().catch(() => {});
        const location = res.headers.get('location');
        if (!location) return { note: `未取正文：HTTP ${res.status} 且没有给出跳转地址` };
        if (hop === MAX_REDIRECTS) return { note: '未取正文：重定向次数过多' };
        try { url = new URL(location, url).href; } catch { return { note: '未取正文：跳转地址无效' }; }
        continue;
      }
      break;
    }
    const type = (res.headers.get('content-type') ?? '').toLowerCase();
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      const retryHint = res.status === 403 || res.status === 429 ? '（对方拒绝访问或限流，不要重复抓取）' : '';
      return { note: `未取正文：HTTP ${res.status}${retryHint}` };
    }
    if (/pdf/.test(type)) {
      await res.body?.cancel().catch(() => {});
      return { note: '未取正文：这是 PDF——按 pdf-reader 技能「网上的 PDF」的做法下载后提取' };
    }
    if (type && !/html|xhtml|xml|text\/plain/.test(type)) {
      await res.body?.cancel().catch(() => {});
      return { note: `未取正文：不是网页（${type.split(';')[0]}）` };
    }
    const article = extractReadable(await readCapped(res.body, FETCH_MAX_BYTES));
    if (!article.content.trim()) return { note: '未取正文：页面里没有文字内容' };
    return {
      content: article.content.slice(0, FETCH_CHARS),
      ...(article.content.length > FETCH_CHARS ? { content_truncated: true } : {}),
      // 没识别出正文容器 → 降级为去标签文本，如实标注
      ...(article.strategy === 'full-page-fallback' ? { extraction: 'raw' } : {}),
    };
  } catch (err) {
    return { note: `未取正文：读取失败（${String(err?.message ?? err).slice(0, 80)}）` };
  }
}

/** 网址的主机名是否就是该站点或它的子域 */
function belongsTo(url, host) {
  try {
    const h = new URL(url).hostname.toLowerCase().replace(/^www\./, '').replace(/\.+$/, '');
    return h === host || h.endsWith(`.${host}`);
  } catch {
    return false;
  }
}

// ── 主流程 ──────────────────────────────────────────────────────────────────

async function main() {
  if (queries.length > MAX_QUERIES) {
    return out({ ok: false, error: `一次最多 ${MAX_QUERIES} 条查询（收到 ${queries.length} 条），请分批提交` });
  }
  if (queries.length === 0) {
    return out({ ok: false, error: '缺少 query（搜索词）；多条查询用 queries 数组一起提交' });
  }
  if (site === null) {
    return out({ ok: false, error: 'site 需要是域名（如 example.com），不带协议、路径和通配符' });
  }

  emitProgress('init', `搜索: ${queries.join(' / ')}`, { percent: 20 });
  const found = await Promise.all(queries.map(searchOne));

  // 合并：按提交顺序排列，同一网址只留第一条；限定站点时把别的站点筛掉
  const seen = new Set();
  const results = [];
  const kept = queries.map(() => 0);
  let rawCount = 0;
  found.forEach((hit, i) => {
    for (const r of hit.results) {
      rawCount += 1;
      const url = String(r.url ?? '');
      if (!/^https?:\/\//i.test(url) || (site && !belongsTo(url, site)) || seen.has(url)) continue;
      seen.add(url);
      kept[i] += 1;
      results.push(queries.length > 1 ? { query: queries[i], ...r } : { ...r });
    }
  });

  // 一条结果都没拿到：说清是后端失败，不编造
  if (rawCount === 0) {
    const lastErr = found.map(h => h.error).filter(Boolean).pop() ?? null;
    return out({ ok: false, error: `全部搜索后端失败（最后错误: ${lastErr}）。可选：.env 配置 CORAL_TAVILY_API_KEY / CORAL_SEARXNG_URL 后重启` });
  }

  if (wantFetch) {
    const tops = results.slice(0, FETCH_TOP_N);
    if (tops.length > 0) {
      emitProgress('fetch', `抓取最靠前的 ${tops.length} 条正文`, { percent: 80 });
      const pages = await Promise.all(tops.map(r => fetchArticle(r.url)));
      tops.forEach((r, i) => Object.assign(r, pages[i]));
    }
    for (const r of results.slice(FETCH_TOP_N)) r.note = `未取正文：只抓最靠前的 ${FETCH_TOP_N} 条`;
  }

  const engine = found.find(h => h.engine)?.engine ?? null;
  const empty = queries.filter((_, i) => kept[i] === 0);
  emitProgress('done', `${results.length} 条（${engine ?? '无可用后端'}）`, { percent: 100 });
  return out({
    ok: true,
    ...(queries.length === 1 ? { query: queries[0] } : { queries }),
    engine,
    results,
    ...(empty.length > 0 ? { empty } : {}),
    ...(results.length === 0 ? { note: `没有来自 ${site} 的结果（搜索引擎返回的 ${rawCount} 条都是别的站点）` } : {}),
    ...(found.some(h => h.engine && isFree(h.engine)) ? { degraded: '免 key 降级通道（结果质量有限，配置 CORAL_TAVILY_API_KEY 可获得更好结果）' } : {}),
  });
}

await main();
