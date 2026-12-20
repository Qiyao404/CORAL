// web-reader — 抓取网页并抽取正文（创新点⑤）
//
// 契约见 ../SKILL.md。要点：
//  · 每个请求自带超时（默认 10s，上限 35s），必须小于脚本的 45s 总超时——不让裸请求拖到整个脚本被杀
//  · 默认桌面浏览器 UA（空 UA / 默认 node UA 是 403 的常见诱因）
//  · 只对可重试错误（连接中断 / 超时 / 5xx）做内部重试；4xx（含 403、429）绝不重试
//  · 失败时整个返回值就是 { error }（技能执行器据此判定为逻辑失败）；error 是一行带 [类型] 的说明
//  · 抓取成功但没识别出正文容器 → 降级为去标签文本（extraction: "raw"），不报错
//  · 走代理：与 http_fetch 读同一份设置（CORAL_HTTP_PROXY / HTTPS_PROXY …）；本机与内网地址照常直连。
//    此前脚本一直是直连——同一个网址 http_fetch 抓得到、本脚本抓不到（真实任务里对同一站点两次超时）
//  · 跳转最多跟 5 跳；换了主机的每一跳先查地址，跳到本机 / 内网的不跟。入参里的网址平台查过，
//    但"公开网页把人引到本机接口"这一跳，入参检查看不到
import { emitProgress, emitLog } from '../../_lib/coral-progress.mjs';
import { extractReadable } from '../../_lib/readability.mjs';
import { createProxyFetch, redirectHopAllowed, redirectRefusalText } from '../../_lib/proxy-fetch.mjs';

const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_TIMEOUT_MS = 35_000;
const DEFAULT_RETRIES = 2;
const MAX_RETRIES = 3;
const DEFAULT_MAX_CHARS = 20_000;
const SCRIPT_TIMEOUT_MS = 45_000;
const MAX_REDIRECTS = 5;
const REDIRECT = new Set([301, 302, 303, 307, 308]);

// 代理要在发第一个请求之前定好；收尾时要关掉（见文件末尾），不然连接会拖住进程不让它退出
const proxy = await createProxyFetch();

const stdin = await new Promise(resolve => {
  let data = '';
  process.stdin.on('data', c => (data += c));
  process.stdin.on('end', () => resolve(data));
});

let input = {};
try {
  const parsed = JSON.parse(stdin || '{}');
  input = parsed && typeof parsed.input === 'object' ? parsed.input : (parsed ?? {});
} catch {
  input = {};
}

/** stdout 是技能的"返回值"通道：只在最后写一次 JSON */
const out = value => process.stdout.write(JSON.stringify(value));
const hostOf = url => { try { return new URL(url).host; } catch { return url.slice(0, 80); } };
const clamp = (n, min, max) => Math.min(Math.max(n, min), max);
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function main() {
  const url = String(input.url ?? '').trim();
  if (!/^https?:\/\//i.test(url)) {
    return { error: `[bad_url] 无效 URL: ${url.slice(0, 120)}` };
  }

  // 超时夹在 [1s, 35s]：上限留足余量，保证"超时 + 抽取"装得进脚本的 45 秒总超时
  const timeoutMs = clamp(Math.round(Number(input.timeout_ms) || DEFAULT_TIMEOUT_MS), 1000, MAX_TIMEOUT_MS);
  const retries = input.retries === undefined || input.retries === null
    ? DEFAULT_RETRIES
    : clamp(Math.round(Number(input.retries) || 0), 0, MAX_RETRIES);
  const maxChars = clamp(Math.round(Number(input.max_chars) || DEFAULT_MAX_CHARS), 500, 50_000);
  const includeLinks = input.include_links === true;
  const userAgent = typeof input.user_agent === 'string' && input.user_agent.trim() ? input.user_agent.trim() : DEFAULT_UA;

  function httpError(status) {
    if (status === 403 || status === 401) {
      return { type: 'blocked', retryable: false, text: `HTTP ${status}: ${url} — 目标站点拒绝访问，不要重打同一 URL；改用替代来源或存档副本` };
    }
    if (status === 408 || status === 429) {
      return { type: 'http_4xx', retryable: false, text: `HTTP ${status}: ${url} — 对方限流 / 请求超时，立刻重试只会更糟；换源或稍后再试` };
    }
    if (status >= 500) {
      return { type: 'http_5xx', retryable: true, text: `HTTP ${status}: ${url} — 服务端临时故障` };
    }
    if (status >= 300 && status < 400) {
      return { type: 'http_4xx', retryable: false, text: `HTTP ${status}: ${url} — 没有给出跳转地址，无法继续；换源，勿重试` };
    }
    return { type: 'http_4xx', retryable: false, text: `HTTP ${status}: ${url} — 地址失效或无权访问，换源，勿重试` };
  }

  function networkError(err) {
    const code = String(err?.cause?.code ?? err?.code ?? '');
    const host = hostOf(url);
    if (err?.name === 'TimeoutError' || /timeout|aborted/i.test(String(err?.message ?? ''))) {
      return { type: 'timeout', retryable: true, text: `请求超时（${timeoutMs}ms）: ${host}` };
    }
    if (/^(ENOTFOUND|EAI_AGAIN)/.test(code) || /getaddrinfo/i.test(String(err?.cause?.message ?? ''))) {
      return { type: 'dns_error', retryable: false, text: `域名无法解析（${code || 'DNS'}）: ${host} — 域名不可达，换源` };
    }
    if (/^(CERT_|ERR_TLS_|SELF_SIGNED|UNABLE_TO_)/.test(code)) {
      return { type: 'network_error', retryable: false, text: `安全连接失败（${code}）: ${host} — 换源或存档副本` };
    }
    return { type: 'network_error', retryable: true, text: `连接失败（${code || String(err?.message ?? err).slice(0, 60)}）: ${host}` };
  }

  /** 网络类失败时，如果代理其实没生效，把原因带上——免得调用方以为是站点的问题，对着同一个地址反复重试 */
  function withProxyNote(fail) {
    if (!proxy.note || (fail.type !== 'timeout' && fail.type !== 'network_error')) return fail;
    return { ...fail, text: `${fail.text}（${proxy.note}）` };
  }

  const SUGGESTION = {
    network_error: '瞬时错误；脚本内已带退避重试，调用方最多再调 1 次，仍失败换源',
    timeout: '可再调 1 次并把 timeout_ms 提到 20000–30000；仍失败放弃该源',
    http_5xx: '服务端临时故障；隔一拍再试 1 次，仍失败换源',
  };

  /** 发一次请求：跟随最多 MAX_REDIRECTS 跳，整趟（含所有跳转）共用一个时限。返回 { res } 或 { fail } */
  async function requestOnce() {
    const signal = AbortSignal.timeout(timeoutMs);
    let current = url;
    for (let hop = 0; ; hop++) {
      const init = {
        headers: {
          'User-Agent': userAgent,
          Accept: 'text/html,application/xhtml+xml',
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        },
        redirect: 'manual',
        signal,
      };
      // 该走代理的走代理通道，本机 / 内网地址直连（代理没生效时就是普通的直连）
      const res = await proxy.request(current, init);
      if (!REDIRECT.has(res.status)) return { res };
      await res.body?.cancel().catch(() => {});
      const location = res.headers.get('location');
      if (!location) return { res }; // 3xx 却没给去向：交给上面按 HTTP 状态报错
      let next;
      try {
        next = new URL(location, current);
      } catch {
        return { fail: { type: 'bad_url', retryable: false, text: `跳转地址无效（${location.slice(0, 80)}）` } };
      }
      if (hop >= MAX_REDIRECTS) {
        return { fail: { type: 'http_4xx', retryable: false, text: `重定向超过 ${MAX_REDIRECTS} 跳（疑似循环跳转）: ${hostOf(url)} — 换源，勿重试` } };
      }
      const verdict = await redirectHopAllowed(current, next);
      if (!verdict.ok) {
        return { fail: { type: 'blocked', retryable: false, text: `${redirectRefusalText(verdict)} — 不跟随；不要重打同一 URL，改用替代来源或存档副本` } };
      }
      emitLog(`跟随跳转 → ${hostOf(next.href)}`, 'info');
      current = next.href;
    }
  }

  // 重试的总耗时不能撞上脚本的 45 秒总超时：给抽取留 2 秒，装不下下一次（退避 + 请求超时）就不重试了
  const startedAt = Date.now();
  let last = null;
  let res = null;
  for (let attempt = 0; ; attempt++) {
    last = null;
    emitProgress('fetch', `抓取 ${url}${attempt ? `（第 ${attempt} 次重试）` : ''}`, { percent: 20 });
    try {
      const r = await requestOnce();
      if (r.fail) {
        last = r.fail;
        res = null;
      } else if (r.res.ok) {
        res = r.res;
        break; // 抓到了：下面的"要不要重试"只对失败的情况算
      } else {
        last = httpError(r.res.status);
        await r.res.body?.cancel().catch(() => {});
        res = null;
      }
    } catch (err) {
      last = networkError(err);
      res = null;
    }
    const backoff = 800 * 2 ** attempt;
    if (!last.retryable || attempt >= retries || Date.now() - startedAt + backoff + timeoutMs > SCRIPT_TIMEOUT_MS - 2000) break;
    emitLog(`抓取失败（${last.type}），${backoff}ms 后第 ${attempt + 1} 次重试`, 'warn');
    await sleep(backoff);
  }

  if (!res) {
    last = withProxyNote(last);
    return { error: `[${last.type}] ${last.text}${SUGGESTION[last.type] ? ` — ${SUGGESTION[last.type]}` : ''}` };
  }

  try {
    emitProgress('extract', '抽取正文', { percent: 60 });
    const html = await res.text();
    const article = extractReadable(html);
    // 没识别出正文容器（article/main/常见正文 class）→ 降级：去标签文本，如实标注
    const readable = article.strategy !== 'full-page-fallback';
    const totalChars = article.content.length;
    const content = article.content.slice(0, maxChars);

    emitProgress('done', `正文 ${totalChars} 字符（${readable ? '正文容器' : '降级为去标签文本'}）`, { percent: 100 });
    emitLog(`标题: ${article.title}`);

    return {
      title: article.title,
      content,
      truncated: totalChars > maxChars,
      total_chars: totalChars,
      extraction: readable ? 'readable' : 'raw',
      ...(includeLinks ? { links: article.links } : {}),
    };
  } catch (err) {
    return { error: `[extract_error] 读取响应失败: ${String(err?.message ?? err).slice(0, 120)}` };
  }
}

try {
  out(await main());
} finally {
  // 写完输出再关代理通道，然后自然退出（输出在管道上立刻 exit 可能被截掉）
  await proxy.close().catch(() => {});
}
