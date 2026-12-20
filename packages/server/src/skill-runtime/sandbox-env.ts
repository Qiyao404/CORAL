import { createRequire } from 'node:module';
import type { ParsedSkillManifest } from '../types/index.js';

/**
 * M0-6：脚本沙箱环境变量白名单（修复 A13 — v1 把宿主全量 process.env 泄给子进程，
 * 包括 LLM_API_KEY 等机密）。
 *
 * 原则：进程级隔离本就不是安全边界（脚本可读整个文件系统），白名单的意义在于
 * 不把机密「主动递给」脚本 — 防止脚本把环境变量打进日志 / 发给外部服务等意外泄漏。
 * 需要的变量由平台以 CORAL_* 前缀显式注入。
 */
const SANDBOX_ENV_WHITELIST: ReadonlySet<string> = new Set([
  // 运行时必需：可执行文件查找 / 临时目录 / Windows 系统变量
  'PATH', 'PATHEXT', 'SYSTEMROOT', 'SYSTEMDRIVE', 'COMSPEC', 'TEMP', 'TMP',
  'APPDATA', 'LOCALAPPDATA', 'HOME', 'USERPROFILE', 'LANG', 'LC_ALL', 'TZ',
  // 代理：脚本外呼网络需要（见 USE.md「代理友好」设计）
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY',
  'http_proxy', 'https_proxy', 'no_proxy', 'all_proxy',
  // 平台自己的代理设置：http_fetch 读的就是它——自己发请求的技能脚本（web-reader 等）要能读到同一份，
  // 否则同一个网址 http_fetch 抓得到、技能脚本抓不到
  'CORAL_HTTP_PROXY',
  // CORAL 政策采集类 Skill 读取的扩展变量（.env）
  'POLICY_NO_PROXY_DOMAINS', 'POLICY_FORCE_DIRECT',
  // 审查 P2：企业 MITM 代理环境的 CA 证书（缺了 = 沙箱内 TLS 握手静默失败、采集 0 条）
  'REQUESTS_CA_BUNDLE', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'CURL_CA_BUNDLE', 'NODE_EXTRA_CA_CERTS',
  // 终审 P1：M4-2 技能依赖的 CORAL_* 集成变量（白名单漏掉 = web-search 永远"未配置"）
  'CORAL_TAVILY_API_KEY', 'CORAL_SEARXNG_URL', 'CORAL_GITHUB_TOKEN',
  // Windows 上 Python 管道输出默认 ANSI 代码页 — 中文输出直接 UnicodeEncodeError
  'PYTHONUTF8', 'PYTHONIOENCODING',
]);

/** 平台自己用的代理组件（undici）的入口文件，技能脚本按需加载（skills/_lib/proxy-fetch.mjs）。
 *  技能可能装在别处（自定义技能目录、安装包布局），从脚本自己的位置往上找不到依赖——所以由平台把自己解析到的那一份的位置递过去。
 *  只解析路径、不加载；平台自己都解析不到就不给（脚本会照常直连，并在失败说明里写明原因） */
const PROXY_MODULE: string | undefined = (() => {
  try {
    return createRequire(import.meta.url).resolve('undici');
  } catch {
    return undefined;
  }
})();

export function buildSandboxEnv(
  manifest: Pick<ParsedSkillManifest, 'name'>,
  ctx: { taskId: string; agentId: string },
  baseEnv: Record<string, string | undefined> = process.env
): Record<string, string> {
  const env: Record<string, string> = {};

  for (const key of SANDBOX_ENV_WHITELIST) {
    const value = baseEnv[key];
    if (value !== undefined) env[key] = value;
  }

  // 平台注入的上下文（显式前缀，脚本按需读取）
  env.CORAL_SKILL_NAME = manifest.name;
  env.CORAL_TASK_ID = ctx.taskId;
  env.CORAL_AGENT_ID = ctx.agentId;
  // 代理组件在哪：与上面透传的代理设置配套，技能脚本才知道去哪儿加载它
  if (PROXY_MODULE) env.CORAL_PROXY_MODULE = PROXY_MODULE;

  // Python 输出编码与无缓冲（stderr 实时进度协议依赖）
  env.PYTHONIOENCODING = 'utf-8';
  env.PYTHONUNBUFFERED = '1';

  return env;
}
