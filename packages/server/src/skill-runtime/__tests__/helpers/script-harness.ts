import { spawn } from 'child_process';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'http';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { resolve, sep } from 'path';

/**
 * 技能脚本黑盒测试的公共夹具（web-digest / arxiv-daily / github-repo-report 用）。
 * 网络全部落在回环地址的桩上；跑脚本的子进程不继承宿主的代理设置（用例自己设），
 * 并预加载两道"不许出回环地址"的闸（内置 fetch 一道、代理组件一道）——万一哪条路漏出去也发不到真实网络。
 */

// 从 helpers 往上六级是仓库根（helpers → __tests__ → skill-runtime → src → server → packages → 根）
export const SKILLS_ROOT = resolve(__dirname, '../../../../../../skills');
export const NET_GUARD = resolve(__dirname, '../fixtures/loopback-only-fetch.cjs').split(sep).join('/');
export const UNDICI_GUARD = resolve(__dirname, '../fixtures/undici-no-direct.cjs').split(sep).join('/');
/** 文档专用的公网地址段：守卫按公网处理；漏出去直连也到不了真实主机 */
export const PUBLIC_IP = '192.0.2.1';
export const NODE_22 = Number(process.versions.node.split('.')[0]) >= 22;

const PROXY_KEYS = ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'ALL_PROXY', 'all_proxy', 'CORAL_HTTP_PROXY', 'NO_PROXY', 'no_proxy'];

export function scriptEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const k of PROXY_KEYS) delete env[k];
  Object.assign(env, extra);
  env.NODE_OPTIONS = [process.env.NODE_OPTIONS, `--require "${NET_GUARD}"`, `--require "${UNDICI_GUARD}"`].filter(Boolean).join(' ');
  return Object.fromEntries(Object.entries(env).filter((pair): pair is [string, string] => pair[1] !== undefined));
}

/** 把技能脚本当进程跑：stdin 喂 {input}，返回 stdout 解析出的 JSON；超时或输出不是 JSON 时拒绝 */
export function runScript(script: string, input: unknown, extraEnv: Record<string, string> = {}): Promise<any> {
  return new Promise((resolveRun, reject) => {
    const child = spawn(process.execPath, [script], { stdio: ['pipe', 'pipe', 'pipe'], env: scriptEnv(extraEnv) });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error(`脚本超时\n${stderr.slice(0, 400)}`)); }, 20_000);
    child.stdout.on('data', d => (stdout += d));
    child.stderr.on('data', d => (stderr += d));
    child.on('close', code => {
      clearTimeout(timer);
      try { resolveRun(JSON.parse(stdout.trim())); } catch { reject(new Error(`stdout 不是 JSON（退出码 ${code}）: ${stdout.slice(0, 200)}\n${stderr.slice(0, 400)}`)); }
    });
    child.on('error', reject);
    child.stdin.end(JSON.stringify({ input }));
  });
}

export function listen(server: Server): Promise<string> {
  return new Promise(r => server.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${(server.address() as { port: number }).port}`)));
}
export function close(server: Server): Promise<void> {
  return new Promise(r => server.close(() => r()));
}

/** 一个临时目录（放脚本写出的文件）；返回目录与清理函数 */
export function tempDir(prefix: string): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(resolve(tmpdir(), prefix));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }) };
}

/**
 * 回环地址上的代理桩：记下请求行（走代理时是完整网址）与 CONNECT 请求（https 目标会先发这个），
 * 怎么应答由调用方给。CONNECT 一律直接断开——本桩不会说 TLS。
 */
export function makeProxy(answer: (u: URL, res: ServerResponse) => void) {
  const log: string[] = [];
  const connects: string[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    log.push(`${req.method} ${req.url}`);
    answer(new URL(req.url ?? '/', 'http://x'), res);
  });
  server.on('connect', (req: IncomingMessage & { url?: string }, socket: { destroy: () => void }) => {
    connects.push(String(req.url));
    socket.destroy();
  });
  return { server, log, connects };
}

/** 另一个本机端口上的"哨兵"：跳转要是不被拦，它会收到请求 */
export function makeSentinel() {
  const state = { hits: 0 };
  const server = createServer((_req: IncomingMessage, res: ServerResponse) => { state.hits++; res.writeHead(200); res.end('secret'); });
  return { server, state };
}
