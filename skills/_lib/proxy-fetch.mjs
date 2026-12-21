/**
 * 带代理的 fetch（技能脚本版；代理组件按需加载）。
 *
 * 给"自己发网络请求"的技能脚本用（web-reader 等）。背景：Node 内置的 fetch 不认代理环境变量——
 * 平台把 HTTP(S)_PROXY / CORAL_HTTP_PROXY 原样递给了脚本，脚本却一直是直连。结果是同一个网址，
 * http_fetch（平台内置，走代理）抓得到，技能脚本抓不到：真实任务里 web-reader 对同一个站点两次都超时，
 * http_fetch 二十一次全部成功。
 *
 * 与平台内置的联网工具（packages/server/src/tools/builtin/http.ts）保持一致的地方：
 *   · 代理地址的取法相同：CORAL_HTTP_PROXY → HTTPS_PROXY → https_proxy → HTTP_PROXY → http_proxy
 *   · 只在 Node 22 及以上生效（代理组件在 Node 20 上加载不了，所以先看版本、不去加载）
 *   · 用不了代理（版本不够 / 组件缺失 / 地址不合法）→ 照常直连，并把原因放在 note 里，
 *     让脚本在网络类失败时如实说出来，而不是让人以为代理生效了
 * 有意不一样的地方：本机 / 内网地址、以及 NO_PROXY 里列出的主机一律直连——
 *   用户放行本地服务是为了读自己机器上的页面，这种请求不该绕到代理那儿去。
 *
 * 证书校验照常进行：这里没有任何关闭它的开关。
 *
 * 跳转（redirectHopAllowed）："网址会换地方"的那一跳由这里把关。入参里的网址平台已经查过，
 * 同一主机端口的跳转不改变目的地、不必再查；换了主机就去查（规则与平台同款，见 outbound-guard.mjs）。
 */
import { isIP } from 'node:net';
import { pathToFileURL } from 'node:url';
import { CATEGORY_LABEL, canonicalHost, checkDestination, classifyAddress, classifyHostName } from './outbound-guard.mjs';

const PROXY_KEYS = ['CORAL_HTTP_PROXY', 'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy'];
/** 代理组件只在这些 Node 版本上加载得了（与 http.ts 相同） */
const MIN_NODE_MAJOR = 22;

/** 代理地址：按与 http_fetch 相同的顺序取；都没设返回空串 */
export function proxyUrlFromEnv(env = process.env) {
  for (const key of PROXY_KEYS) {
    const value = String(env[key] ?? '').trim();
    if (value) return value;
  }
  return '';
}

/** NO_PROXY：逗号分隔的主机名（带不带前导点都行，子域也算）；`*` 表示全部直连 */
export function parseNoProxy(raw) {
  const all = String(raw ?? '').split(',').some(entry => entry.trim() === '*');
  const hosts = String(raw ?? '').split(',').map(entry => canonicalHost(entry.trim().replace(/^\.+/, ''))).filter(Boolean);
  return { all, hosts };
}

/** 这个主机名不走代理：NO_PROXY 里列了，或者是本机 / 内网的字面量地址与本机名 */
export function shouldBypassProxy(hostname, noProxy = { all: false, hosts: [] }) {
  const host = canonicalHost(String(hostname ?? ''));
  if (!host) return true;
  if (noProxy.all) return true;
  if (noProxy.hosts.some(entry => host === entry || host.endsWith(`.${entry}`))) return true;
  if (classifyHostName(host)) return true;
  return isIP(host) !== 0 && classifyAddress(host) !== 'public';
}

/**
 * 加载代理组件。先按脚本自己的位置找（技能装在仓库里时找得到）；找不到，再用平台递过来的位置
 * （CORAL_PROXY_MODULE）——技能装在别处时（自定义技能目录、安装包布局），从脚本自己的位置往上找不到依赖。
 *   tryLocal  第一条路怎么找（测试注入；缺省 import('undici')）
 */
export async function loadUndiciWithFallback({ tryLocal = () => import('undici'), env = process.env } = {}) {
  try {
    return await tryLocal();
  } catch (first) {
    const entry = String(env.CORAL_PROXY_MODULE ?? '').trim();
    if (!entry) throw first;
    return import(pathToFileURL(entry).href);
  }
}

/**
 * 建一个"带代理的 fetch"。
 *   env          环境变量（测试注入；缺省读进程的）
 *   loadUndici   怎么加载代理组件（测试注入；缺省 import('undici')）
 *   nodeVersion  Node 版本号（测试注入）
 * 返回：
 *   request(url, init)   发请求：该走代理的走代理通道，其余直连（代理生效时直连也显式给自己的通道）
 *   fetch                request 内部用的 fetch（代理生效时是代理组件自带的那个，通道必须与它配套；否则是内置 fetch）
 *   dispatcherFor(url)   这个网址该用的代理通道：undefined = 不走代理
 *   proxyActive          代理这次到底用上了没有
 *   note                 用不上代理时的原因（代理生效或没设代理时为空串）
 *   close()              收尾：关掉通道，不然连接会拖住脚本进程不让它退出
 */
export async function createProxyFetch({ env = process.env, loadUndici = () => loadUndiciWithFallback({ env }), nodeVersion = process.versions.node } = {}) {
  const proxyUrl = proxyUrlFromEnv(env);
  const direct = { fetch: globalThis.fetch, proxyUrl, proxyActive: false, note: '', dispatcherFor: () => undefined, request: (target, init) => globalThis.fetch(target, init), close: async () => {} };
  if (!proxyUrl) return direct;

  const major = Number.parseInt(String(nodeVersion).split('.')[0], 10);
  let parsedProxy;
  try { parsedProxy = new URL(proxyUrl); } catch {
    return { ...direct, note: '已配置代理，但代理地址不合法，本次是直连' };
  }
  if (parsedProxy.protocol !== 'http:' && parsedProxy.protocol !== 'https:') {
    return { ...direct, note: '已配置代理，但代理地址不是 http(s) 开头，本次是直连' };
  }
  if (!(major >= MIN_NODE_MAJOR)) {
    return { ...direct, note: `已配置代理，但脚本里的代理组件需要 Node ${MIN_NODE_MAJOR} 及以上，这个环境用不了，本次是直连` };
  }
  let undici;
  try {
    undici = await loadUndici();
  } catch {
    return { ...direct, note: '已配置代理，但脚本加载不了代理组件（安装不完整或组件不兼容），本次是直连' };
  }
  if (typeof undici?.ProxyAgent !== 'function' || typeof undici?.fetch !== 'function') {
    return { ...direct, note: '已配置代理，但脚本加载不了代理组件（安装不完整或组件不兼容），本次是直连' };
  }
  let agent;
  try {
    agent = new undici.ProxyAgent({ uri: proxyUrl });
  } catch {
    return { ...direct, note: '已配置代理，但代理地址不合法，本次是直连' };
  }
  // 代理生效时，不走代理的请求也显式给自己的通道——不用全局那个：全局通道是这个组件与 Node 内置 fetch
  // 共用的，谁都可能改它。显式给通道之后，"这条请求走没走代理"在代码里一目了然
  const directAgent = typeof undici.Agent === 'function' ? new undici.Agent() : undefined;
  const noProxy = parseNoProxy(env.NO_PROXY ?? env.no_proxy);
  const dispatcherFor = target => {
    const hostname = target instanceof URL ? target.hostname : new URL(String(target)).hostname;
    return shouldBypassProxy(hostname, noProxy) ? undefined : agent;
  };
  return {
    fetch: undici.fetch,
    proxyUrl,
    proxyActive: true,
    note: '',
    dispatcherFor,
    /** 发请求：该走代理的走代理通道，其余走自己的直连通道 */
    request(target, init) {
      const via = dispatcherFor(target) ?? directAgent;
      return undici.fetch(target, via ? { ...init, dispatcher: via } : init);
    },
    close: async () => {
      await Promise.all([agent.close().catch(() => {}), directAgent?.close().catch(() => {})]);
    },
  };
}

const hostPort = u => `${canonicalHost(u.hostname)}:${u.port === '' ? (u.protocol === 'https:' ? 443 : 80) : u.port}`;

/**
 * 这一跳跳转能不能跟。只做判定，不发请求。
 *   同一主机（端口也相同）→ 放行，不查域名解析（上一个地址已经查过，目的地没变）
 *   非 http(s) → 拒（category: 'scheme'）
 *   换了主机 → 按 outbound-guard 的规则查；resolve / allowedHosts 透传给 checkDestination（测试注入用）
 */
export async function redirectHopAllowed(fromUrl, toUrl, { allowedHosts = [], resolve } = {}) {
  const from = fromUrl instanceof URL ? fromUrl : new URL(String(fromUrl));
  const to = toUrl instanceof URL ? toUrl : new URL(String(toUrl));
  if (!/^https?:$/.test(to.protocol)) return { ok: false, category: 'scheme', host: to.protocol.slice(0, -1) };
  if (hostPort(from) === hostPort(to)) return { ok: true };
  const verdict = await checkDestination(to, { allowedHosts, ...(resolve ? { resolve } : {}) });
  return verdict.ok ? { ok: true } : { ok: false, category: verdict.category, host: verdict.host };
}

/** 拒绝原因的大白话：给脚本的出错说明用 */
export function redirectRefusalText(verdict) {
  if (verdict.category === 'scheme') return `跳转后的地址不是 http(s)（${verdict.host}）`;
  return `跳转后的地址属于${CATEGORY_LABEL[verdict.category] ?? verdict.category}（${verdict.host}）`;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * 发请求并跟随跳转（最多 maxRedirects 跳）。跳转不交给底层自动跟——每一跳先过 redirectHopAllowed。
 *   request      怎么发单个请求（通常就是 proxy.request）；这里每次都以 redirect: 'manual' 调它
 *   onHop        每跟一跳回调一次（next 是 URL 对象），脚本拿它写日志
 * 返回二选一：
 *   { response }  最终响应（不是跳转；或者 3xx 却没给去向——原样交回，由调用方按状态码处理）
 *   { refused }   没跟下去的原因，kind 是：'invalid-location' 跳转地址不合法 | 'too-many' 超过上限 | 'destination' 目标地址不允许
 */
export async function followRedirects(request, firstUrl, init = {}, { maxRedirects = 5, onHop } = {}) {
  let current = String(firstUrl);
  for (let hop = 0; ; hop++) {
    const res = await request(current, { ...init, redirect: 'manual' });
    if (!REDIRECT_STATUSES.has(res.status)) return { response: res };
    await res.body?.cancel().catch(() => {});
    const location = res.headers.get('location');
    if (!location) return { response: res };
    let next;
    try {
      next = new URL(location, current);
    } catch {
      return { refused: { kind: 'invalid-location', detail: location.slice(0, 80) } };
    }
    if (hop >= maxRedirects) return { refused: { kind: 'too-many', detail: new URL(firstUrl).host, maxRedirects } };
    const verdict = await redirectHopAllowed(current, next);
    if (!verdict.ok) return { refused: { kind: 'destination', verdict } };
    if (onHop) onHop(next);
    current = next.href;
  }
}

/** followRedirects 没跟下去时的说明 */
export function followRefusalText(refused) {
  if (refused.kind === 'invalid-location') return `跳转地址无效（${refused.detail}）`;
  if (refused.kind === 'too-many') return `重定向超过 ${refused.maxRedirects} 跳（疑似循环跳转）: ${refused.detail}`;
  return redirectRefusalText(refused.verdict);
}
