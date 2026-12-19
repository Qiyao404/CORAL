// 测试夹具：由 web-search-script.test.ts 通过 NODE_OPTIONS=--require 预加载进技能脚本的进程
// （--require 在所有支持的 Node 版本上都能放进 NODE_OPTIONS；预加载发生在入口模块之前，入口是 ESM 也一样）。
//
// 把 fetch 封成"只许打回环地址"：技能脚本的降级通道是写死的公网地址，本机桩没接住的请求
// （比如某条查询 0 条结果后降级到免 key 通道）会在这里当场失败，而不是真的发出去——
// 测试不许碰真实网络，这条兜底不依赖用例写得对不对。
const realFetch = globalThis.fetch;
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

globalThis.fetch = async (input, init) => {
  const raw = typeof input === 'string' || input instanceof URL ? String(input) : input.url;
  const host = new URL(raw).hostname;
  if (!LOOPBACK.has(host)) throw new Error(`[test-net-guard] 测试不碰真实网络：已拦下对 ${host} 的请求`);
  return realFetch(input, init);
};
