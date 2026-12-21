/**
 * 出口清单：运行时里所有"会自己发网络请求"的地方，逐个登记它靠什么把守。
 *
 * 为什么要这张表：模型能影响的代码如果可以随便发请求，"接口见戳就拒"和"目的地检查"就可能被绕过去——
 * 多一个没人知道的出口，就多一条绕路。所以出口必须是有限的、登记过的；新加一个，先想清楚它怎么把守，再来登记。
 *
 * 由 security/__tests__/outbound-exits.test.ts 守着：
 *  · 源码和技能脚本里出现了"发请求"的写法，而文件不在这张表里 → 红；
 *  · 表里的文件已经不存在、或者里面已经没有发请求的写法 → 红（过期条目要删）；
 *  · 任何出口都不许关闭证书校验（verify=False、rejectUnauthorized:false、curl -k……）→ 红。
 *
 * 扫描看不到的（如实）：各家 SDK 内部的网络层（模型 SDK、外部工具服务的客户端）——它们的地址来自用户的配置，
 * 模型改不了，这里不登记。
 */
export interface OutboundExit {
  /** 这个出口是什么 */
  what: string;
  /** 靠什么把守 */
  guard: string;
}

const SKILL_INPUT_GUARD = '技能执行器把入参里出现的全部网址过一遍目的地检查（本机 / 内网地址一律拒绝）';
/** 网址不是来自入参的技能脚本：平台那一层看不到它要访问的地址，脚本自己带一份同款目的地检查 */
const IN_SCRIPT_GUARD = '脚本内的同款目的地检查（skills/_lib/outbound-guard.mjs，与平台那份有对照用例钉在一起）：本机 / 内网地址一律拒绝，每一跳重定向都查';
/** 经共用零件发请求的技能脚本：代理设置与逐跳检查集中在一处（哪些脚本直连、为什么，由出口清单的测试盯着） */
const SHARED_FETCH_GUARD = '经 skills/_lib/proxy-fetch.mjs 发请求（读与 http_fetch 同一份代理设置，跳转逐站查地址）';

export const OUTBOUND_EXITS: Readonly<Record<string, OutboundExit>> = {
  'packages/server/src/tools/builtin/http.ts': {
    what: '联网工具 http_fetch 的统一出站函数',
    guard: '每个请求带自我标记（本机管理接口见戳拒收写请求）；每一跳重定向都过目的地检查',
  },
  'packages/server/src/providers/openai-compat.ts': {
    what: '模型端点请求（含自签证书端点的自定义通道）',
    guard: '地址来自用户的模型配置，模型改不了；不转发模型给的请求头',
  },
  'packages/server/src/cli/doctor.ts': {
    what: '命令行自检：访问本机服务的健康接口',
    guard: '人运行的命令，只发 GET',
  },
  'packages/server/src/skill-runtime/sandbox-env.ts': {
    what: '脚本沙箱的环境变量：把代理组件的位置递给技能脚本（只解析路径，不加载、不发请求）',
    guard: '解析不到就不给；真正发请求的是技能脚本，各自登记并把守',
  },
  'skills/arxiv-daily/scripts/main.mjs': { what: '论文速递：访问公开的论文接口', guard: '接口地址写死；' + SHARED_FETCH_GUARD },
  'skills/github-repo-report/scripts/main.mjs': { what: '仓库报告：访问代码托管平台的公开接口', guard: '接口地址写死；' + SKILL_INPUT_GUARD + '；' + SHARED_FETCH_GUARD },
  'skills/information-filter/scripts/normalize.py': { what: '信息筛选：抓取列表里各网址的标题与摘要', guard: SKILL_INPUT_GUARD },
  'skills/web-digest/scripts/main.mjs': { what: '网页摘要：抓取给定的网址（走代理或直连），跟随跳转', guard: SKILL_INPUT_GUARD + '；' + SHARED_FETCH_GUARD },
  'skills/web-reader/scripts/main.mjs': { what: '网页阅读：抓取给定的网址（走代理或直连），跟随跳转', guard: SKILL_INPUT_GUARD + '；' + SHARED_FETCH_GUARD },
  'skills/web-search/scripts/main.mjs': {
    what: '联网搜索：访问搜索服务；可选把搜索结果页的正文抓回来',
    guard: '搜索后端地址写死、直连（真实对照：经代理的结果更差，所以不代理）；结果页的网址来自搜索引擎（入参检查看不到）→ ' + IN_SCRIPT_GUARD,
  },
  'skills/_lib/proxy-fetch.mjs': {
    what: '技能脚本共用的"带代理的 fetch"零件（网页阅读、网页摘要、论文速递、仓库报告经它发请求）',
    guard: '只提供通道、不决定访问哪里——调用它的脚本各自登记并把守；本机 / 内网地址与 NO_PROXY 里的主机不走代理；证书校验照常',
  },
};
