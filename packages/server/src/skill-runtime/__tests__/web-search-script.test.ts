import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'http';
import { spawn } from 'child_process';
import { resolve, sep } from 'path';
import { pathToFileURL } from 'url';

/**
 * web-search 技能脚本的黑盒测试：按 SKILL.md 写的契约逐条核对（把脚本当进程跑，喂 stdin、读 stdout）。
 *
 * 背景（2026-12-19）：一次技能修订在清单里加了 queries / fetch / site 三个参数，脚本一行没跟——
 * 模型照清单调用，直接吃到"缺少 query"。清单里写了的入参，脚本必须认，并且每一条都有用例盯着
 * （query / queries / max / site / fetch 五个参数在这里全部真的调用一遍）。
 *
 * 不碰真实网络，两层保证：
 *  · 搜索走 SearXNG 这一级（CORAL_SEARXNG_URL 指到本机桩），正常路径根本轮不到免 key 通道；
 *  · 预加载夹具 fixtures/loopback-only-fetch.cjs 把 fetch 封成"只许打回环地址"——
 *    桩没接住的请求（降级到免 key 通道）当场失败，不会真的发出去。
 */

const SCRIPT = resolve(__dirname, '../../../../../skills/web-search/scripts/main.mjs');
const NET_GUARD = resolve(__dirname, 'fixtures/loopback-only-fetch.cjs').split(sep).join('/');

type Result = { title: string; url: string; content: string };
let server: Server;
let base = '';
let port = 0;
/** 桩收到的每个请求（路径 + 查询串），按先后 */
let hits: string[] = [];
/** 每条查询返回什么；返回空数组 = 这条查询 0 条结果；返回 null = 搜索后端直接故障 */
let respond: (q: string) => Result[] | null = defaultResults;

function defaultResults(q: string): Result[] {
  return Array.from({ length: 5 }, (_, i) => ({
    title: `${q} 结果 ${i + 1}`,
    url: `${base}/article/${encodeURIComponent(q)}/${i + 1}`,
    content: `${q} 的摘要 ${i + 1}`,
  }));
}
const ARTICLE = (id: string) => `<html><head><title>文章 ${id}</title></head><body><nav>菜单</nav><article><h1>标题 ${id}</h1>
<p>${`第 ${id} 篇文章的正文，关键数字 12345。`.repeat(20)}</p></article></body></html>`;

beforeAll(async () => {
  server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://x');
    hits.push(url.pathname + url.search);
    const html = (body: string) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(body); };
    if (url.pathname === '/search') {
      const list = respond(url.searchParams.get('q') ?? '');
      if (!list) { res.writeHead(500); res.end('down'); return; }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ results: list }));
      return;
    }
    if (url.pathname === '/secret') { html('<html><body><p>本机接口的私密内容</p></body></html>'); return; }
    if (url.pathname === '/article/forbidden') { res.writeHead(403); res.end('denied'); return; }
    if (url.pathname === '/article/pdf') { res.writeHead(200, { 'content-type': 'application/pdf' }); res.end('%PDF-1.4 fake'); return; }
    if (url.pathname === '/article/redirect-local') { res.writeHead(302, { location: `http://localhost:${port}/secret` }); res.end(); return; }
    if (url.pathname === '/article/long') { html(`<html><body><article><p>${'很长的正文。'.repeat(1500)}</p></article></body></html>`); return; }
    if (url.pathname === '/article/plain') { html('<html><body><p>没有正文容器的页面，只是一段散落的文字。</p></body></html>'); return; }
    if (url.pathname.startsWith('/article/')) { html(ARTICLE(url.pathname.split('/').pop() ?? '')); return; }
    res.writeHead(404); res.end();
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
  port = (server.address() as { port: number }).port;
  base = `http://127.0.0.1:${port}`;
});
beforeEach(() => { hits = []; respond = defaultResults; });
afterAll(async () => { await new Promise<void>(r => server.close(() => r())); });

const searched = () => hits.filter(h => h.startsWith('/search?')).map(h => new URL(h, 'http://x').searchParams.get('q') ?? '');
// 多条查询是并行发出的，到达先后不固定：比对前先排序
const searchedInAnyOrder = () => [...searched()].sort();
const articleHits = () => hits.filter(h => h.startsWith('/article/'));
const secretHits = () => hits.filter(h => h.startsWith('/secret')).length;

/**
 * 跑一次技能脚本：stdin 喂 {input}，返回 stdout 解析出的 JSON。
 * allowLocalFetch：把本机桩放进"抓正文的放行名单"——真实运行里没有这份名单（见 sandbox-env.ts 的白名单），
 * 所以不带它的用例里，指向本机的页面一律不抓。
 */
function run(input: Record<string, unknown>, opts: { allowLocalFetch?: boolean } = {}): Promise<any> {
  return new Promise((resolveRun, reject) => {
    const env: Record<string, string | undefined> = { ...process.env, CORAL_SEARXNG_URL: base, NODE_OPTIONS: `--require "${NET_GUARD}"` };
    delete env.CORAL_TAVILY_API_KEY;   // 宿主机器上配了也不许用：测试只走本机桩这一级
    if (opts.allowLocalFetch) env.CORAL_SEARCH_FETCH_ALLOWED_HOSTS = `127.0.0.1:${port}`;
    const child = spawn(process.execPath, [SCRIPT], { stdio: ['pipe', 'pipe', 'pipe'], env });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error(`脚本超时\n${stderr}`)); }, 30_000);
    child.stdout.on('data', d => (stdout += d));
    child.stderr.on('data', d => (stderr += d));
    child.on('close', code => {
      clearTimeout(timer);
      try { resolveRun(JSON.parse(stdout.trim())); } catch { reject(new Error(`stdout 不是 JSON（退出码 ${code}）: ${stdout.slice(0, 200)}\n${stderr.slice(0, 600)}`)); }
    });
    child.on('error', reject);
    child.stdin.end(JSON.stringify({ input }));
  });
}

describe('web-search 脚本 · 清单里写了的入参，脚本都认', () => {
  it('前提：搜索打到了本机桩（SearXNG 这一级），不是真实搜索服务', async () => {
    const r = await run({ query: '销量 榜单' });
    expect(r.ok).toBe(true);
    expect(searched()).toEqual(['销量 榜单']);
  });

  it('单条 query：返回形状不变（query / engine / results[title,url,snippet]），不带批量与正文相关的字段', async () => {
    const r = await run({ query: '销量 榜单' });
    expect(Object.keys(r).sort()).toEqual(['engine', 'ok', 'query', 'results']);
    expect(r.query).toBe('销量 榜单');
    expect(r.engine).toBe('searxng');
    expect(r.results).toHaveLength(5);
    for (const item of r.results) {
      expect(Object.keys(item).sort()).toEqual(['snippet', 'title', 'url']);
      expect(item.title).toContain('销量 榜单');
      expect(item.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/article\//);
      expect(typeof item.snippet).toBe('string');
    }
  });

  it('max：每条查询最多返回这么多条（下限 1、上限 10 由脚本夹住；0 当成没给）', async () => {
    expect((await run({ query: 'Q', max: 2 })).results).toHaveLength(2);
    expect((await run({ query: 'Q', max: -3 })).results).toHaveLength(1);    // 下限 1
    expect((await run({ query: 'Q', max: 999 })).results).toHaveLength(5);   // 上限 10 夹住；桩每条查询本来只有 5 条
    expect((await run({ query: 'Q', max: 0 })).results).toHaveLength(5);     // 0 当成没给 → 默认 5
  });

  it('只给 queries（清单里的批量写法）：每条都搜了，结果按提交顺序、各自带着 query，重复网址只留第一条', async () => {
    const shared = `${base}/article/shared/1`;
    respond = q => (q === '甲' ? [mk('甲1', `${base}/article/甲/1`), mk('共用', shared), mk('甲3', `${base}/article/甲/3`)] : [mk('共用', shared), mk('乙2', `${base}/article/乙/2`)]);
    const r = await run({ queries: ['甲', '乙'] });
    expect(searchedInAnyOrder()).toEqual(['乙', '甲']);   // 前提：两条查询都真的发出去了
    expect(r.ok).toBe(true);
    expect(r.queries).toEqual(['甲', '乙']);
    expect(r.query).toBeUndefined();
    expect(r.results.map(x => [x.title, x.query])).toEqual([['甲1', '甲'], ['共用', '甲'], ['甲3', '甲'], ['乙2', '乙']]);
  });

  it('query 与 queries 同时给：合成一张单子，重复的去掉', async () => {
    const r = await run({ query: '甲', queries: ['甲', '乙'] });
    expect(searchedInAnyOrder()).toEqual(['乙', '甲']);
    expect(r.queries).toEqual(['甲', '乙']);
  });

  it('批量里有一条查不到 → 其余照常返回，查不到的那条列在 empty 里', async () => {
    respond = q => (q === '甲' ? [mk('甲1', `${base}/article/甲/1`)] : []);
    const r = await run({ queries: ['甲', '乙'] });
    expect(searchedInAnyOrder()).toEqual(['乙', '甲']);
    expect(r.ok).toBe(true);
    expect(r.results.map(x => x.query)).toEqual(['甲']);
    expect(r.empty).toEqual(['乙']);
  });

  it('既没有 query 也没有 queries → 整个返回值只有一句说明，一次搜索都不发', async () => {
    const r = await run({ max: 3 });
    expect(Object.keys(r)).toEqual(['ok', 'error']);
    expect(r.ok).toBe(false);
    expect(r.error).toContain('缺少 query');
    expect(hits).toEqual([]);
  });

  it('queries 超过 4 条 → 说清上限，一次搜索都不发', async () => {
    const r = await run({ queries: ['1', '2', '3', '4', '5'] });
    expect(r.ok).toBe(false);
    expect(r.error).toContain('最多 4 条');
    expect(r.error).toContain('收到 5 条');
    expect(hits).toEqual([]);
  });

  it('site：每条查询拼上 site:，返回结果里别的站点被筛掉', async () => {
    respond = () => [mk('站内一', 'https://carnewschina.com/2024/01/a/'), mk('站外', 'https://other.example/a'), mk('站内二', 'https://www.carnewschina.com/2024/02/b/')];
    const r = await run({ query: 'BEV sales', site: 'carnewschina.com' });
    expect(searched()).toEqual(['BEV sales site:carnewschina.com']);   // 前提：操作符真的交给了搜索引擎
    expect(r.results.map(x => x.url)).toEqual(['https://carnewschina.com/2024/01/a/', 'https://www.carnewschina.com/2024/02/b/']);
  });

  it('site 写成网址也认（归一成主机名）；不像域名 → 报错，一次搜索都不发', async () => {
    const ok = await run({ query: 'BEV sales', site: 'https://www.carnewschina.com/news/' });
    expect(ok.ok).toBe(true);
    expect(searched()).toEqual(['BEV sales site:carnewschina.com']);
    hits = [];
    const bad = await run({ query: 'BEV sales', site: 'car news.com' });
    expect(bad.ok).toBe(false);
    expect(bad.error).toContain('site');
    expect(hits).toEqual([]);
  });

  it('site 限定下搜索引擎只给了别的站点 → 如实说"没有来自该站点的结果"，不算后端失败', async () => {
    respond = () => [mk('站外', 'https://other.example/a')];
    const r = await run({ query: 'BEV sales', site: 'carnewschina.com' });
    expect(searched()).toHaveLength(1);
    expect(r.ok).toBe(true);
    expect(r.results).toEqual([]);
    expect(r.empty).toEqual(['BEV sales']);
    expect(r.note).toContain('没有来自 carnewschina.com 的结果');
  });
});

describe('web-search 脚本 · fetch：把最靠前几条的正文抓回来', () => {
  it('fetch: true → 最靠前的 3 条带正文，其余的注明没抓；整次调用仍是 ok', async () => {
    const r = await run({ query: 'Q', fetch: true }, { allowLocalFetch: true });
    expect(r.ok).toBe(true);
    expect(r.results).toHaveLength(5);
    expect(articleHits()).toHaveLength(3);   // 前提：真的去抓了 3 页，而且只抓了 3 页
    for (const item of r.results.slice(0, 3)) {
      expect(item.content).toContain('关键数字 12345');
      expect(item.content).not.toContain('菜单');          // 抽的是正文，不是整页
      expect(item.note).toBeUndefined();
      expect(item.content_truncated).toBeUndefined();
    }
    for (const item of r.results.slice(3)) expect(item.note).toBe('未取正文：只抓最靠前的 3 条');
  });

  it('默认不抓正文：一条页面请求都不发，结果里也没有正文相关的字段', async () => {
    const r = await run({ query: 'Q' }, { allowLocalFetch: true });
    expect(r.results).toHaveLength(5);
    expect(articleHits()).toEqual([]);
    for (const item of r.results) {
      expect(item.content).toBeUndefined();
      expect(item.note).toBeUndefined();
    }
  });

  it('其中一页拒绝访问（403）→ 只有那一条标"未取正文"，其余照常；整次调用仍是 ok', async () => {
    respond = q => [mk('被拒的页', `${base}/article/forbidden`), ...defaultResults(q)];
    const r = await run({ query: 'Q', fetch: true }, { allowLocalFetch: true });
    expect(r.ok).toBe(true);
    expect(r.results[0].note).toBe('未取正文：HTTP 403（对方拒绝访问或限流，不要重复抓取）');
    expect(r.results[1].content).toContain('关键数字 12345');
    expect(r.results[2].content).toContain('关键数字 12345');
  });

  it('没有放行名单时，指向本机地址的结果一律不抓，并说清原因', async () => {
    const r = await run({ query: 'Q', fetch: true });
    expect(r.ok).toBe(true);
    expect(articleHits()).toEqual([]);   // 一页都没请求
    expect(r.results[0].note).toBe('未取正文：目标地址属于本机（127.0.0.1），联网工具默认不访问');
    expect(r.results[1].note).toContain('未取正文');
  });

  it('结果里混进本机主机名 / 云元数据地址 → 不抓（那台"服务"一次都没被请求），各自标明类别', async () => {
    respond = q => [mk('正常的页', `${base}/article/Q/1`), mk('本机接口', `http://localhost:${port}/secret`), mk('元数据', 'http://169.254.169.254/latest/meta-data'), ...defaultResults(q)];
    const r = await run({ query: 'Q', fetch: true }, { allowLocalFetch: true });
    expect(r.results[0].content).toContain('关键数字 12345');   // 前提：这一条放行名单里有的本机地址抓到了——下面两条没抓是规则的功劳，不是环境
    expect(r.results[1].note).toBe('未取正文：目标地址属于本机或内网的主机名（localhost），联网工具默认不访问');
    expect(r.results[2].note).toBe('未取正文：目标地址属于链路本地（含云元数据地址）（169.254.169.254），联网工具默认不访问');
    expect(secretHits()).toBe(0);
  });

  it('能抓的页面把请求重定向到本机地址 → 在那一跳停下，不接着请求', async () => {
    respond = q => [mk('会跳走的页', `${base}/article/redirect-local`), ...defaultResults(q).slice(1)];
    const r = await run({ query: 'Q', fetch: true }, { allowLocalFetch: true });
    expect(articleHits().filter(h => h === '/article/redirect-local')).toHaveLength(1);   // 前提：第一跳确实请求了
    expect(r.results[0].note).toContain('未取正文');
    expect(r.results[0].note).toContain('localhost');
    expect(r.results[0].content).toBeUndefined();
    expect(secretHits()).toBe(0);
  });

  it('结果是 PDF → 标明是 PDF、指向 pdf-reader 的做法，不把二进制当正文', async () => {
    respond = q => [mk('一份 PDF', `${base}/article/pdf`), ...defaultResults(q)];
    const r = await run({ query: 'Q', fetch: true }, { allowLocalFetch: true });
    expect(r.results[0].content).toBeUndefined();
    expect(r.results[0].note).toContain('未取正文');
    expect(r.results[0].note).toContain('PDF');
    expect(r.results[0].note).toContain('pdf-reader');
  });

  it('正文超过带回上限 → 截断并标注；没有正文容器的页面 → 降级为去标签文本并如实标注', async () => {
    respond = q => [mk('很长的页', `${base}/article/long`), mk('散落文字的页', `${base}/article/plain`), ...defaultResults(q)];
    const r = await run({ query: 'Q', fetch: true }, { allowLocalFetch: true });
    expect(r.results[0].content).toHaveLength(1500);
    expect(r.results[0].content_truncated).toBe(true);
    expect(r.results[1].content).toContain('没有正文容器的页面');
    expect(r.results[1].content).not.toContain('<p>');
    expect(r.results[1].extraction).toBe('raw');
    expect(r.results[1].content_truncated).toBeUndefined();
  });
});

describe('web-search 脚本 · 失败如实', () => {
  it('搜索后端全部不可用 → ok:false 说清是后端失败，不编造结果', async () => {
    respond = () => null;   // 本机桩故障；后面的免 key 通道被夹具拦下（没有真的发出去）
    const r = await run({ query: 'Q' });
    expect(searched()).toEqual(['Q']);   // 前提：桩确实收到了这次搜索
    expect(r.ok).toBe(false);
    expect(r.error).toContain('全部搜索后端失败');
    expect(r.results).toBeUndefined();
  });
});

function mk(title: string, url: string): Result {
  return { title, url, content: `${title} 的摘要` };
}
