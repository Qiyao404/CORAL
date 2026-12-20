// 测试夹具：由 web-reader-script.test.ts 通过 NODE_OPTIONS=--require 预加载进技能脚本的进程（与 loopback-only-fetch.cjs 一起）。
//
// loopback-only-fetch.cjs 封的是 Node 内置的 fetch；web-reader 配了代理时用的是代理组件（undici）自带的 fetch，它管不到。
// 两套 fetch 共用一个"全局通道"。这里给这个全局通道加一道闸：没指定通道的请求，不是回环地址就当场失败，
// 而不是真的连到公网去。正常情况下脚本给每个请求都显式指定了通道（代理通道，或自己的直连通道），根本不经过这里——
// 万一哪天回归成"不指定通道就发出去"，这里会拦住。回环地址的请求转交给内置 fetch 原来那个通道（普通直连照常）。
//
// 代理组件只在 Node 22 及以上加载得了（脚本在低版本上本来就不用它），所以先看版本、不去试。
const major = Number.parseInt(process.versions.node.split('.')[0], 10);
if (major >= 22) {
  try {
    // 先让内置 fetch 把它自己的全局通道建好（它是用到时才建的）：不先建，下面取到的"原来的通道"会是代理组件那一版的，内置 fetch 用不了。
    // 信号一上来就是取消状态：不会真的发出去
    globalThis.fetch('http://127.0.0.1:9/', { signal: AbortSignal.abort() }).catch(() => {});
    const undici = require('undici');
    const original = undici.getGlobalDispatcher();
    const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
    undici.setGlobalDispatcher({
      dispatch(opts, handler) {
        let host = '';
        try { host = new URL(String(opts.origin)).hostname; } catch { /* 看不出目的地就按不允许处理 */ }
        if (!LOOPBACK.has(host)) {
          throw new Error(`[test-net-guard] 测试不碰真实网络：已拦下一次没指定通道的请求（${host || '未知地址'}）`);
        }
        return original.dispatch(opts, handler);
      },
    });
  } catch { /* 加载不了代理组件：无需设防 */ }
}
