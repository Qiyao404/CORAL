import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync, readdirSync, readFileSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join, relative, basename, sep } from 'path';
import { fileURLToPath } from 'node:url';

/**
 * 路由清单与分级（2026-12-18）：本机管理接口没有账号体系，靠"运行时自己发的请求带戳、写接口见戳就拒"来防模型。
 * 这一层要成为结构性默认值，而不是"这次堵上了"——所以要有三样东西：
 *  ① 所有路由只在一处注册（api/index.ts），测试看得到每一条；
 *  ② 每条路由在登记表（api/route-registry.ts）里定级：read / write；
 *  ③ 每一条 write 路由都真的拒绝带自我标记的请求（新加的写接口忘了这回事 → 这里变红）。
 */

const tmp = mkdtempSync(join(tmpdir(), 'coral-routes-'));
process.env.DATABASE_PATH = join(tmp, 'routes.db');
// 防线：这个测试只发"带标记的写请求"，照理在入口就被拒、到不了业务代码；
// 万一到了，也不许打到任何真实模型（默认配置指向本机必然拒连的占位地址）
process.env.LLM_BASE_URL = 'http://127.0.0.1:1/v1';
process.env.LLM_MODEL = 'placeholder-model';
process.env.LLM_API_KEY = 'placeholder-key';

const Fastify = (await import('fastify')).default;
const { registerApiRoutes } = await import('../index.js');
const { ROUTE_REGISTRY } = await import('../route-registry.js');
const { installSelfRequestGuard, SELF_STAMP_HEADER, SELF_REQUEST_BLOCKED_CODE } = await import('../../security/self-stamp.js');
const { closeDb } = await import('../../store/index.js');

let app: ReturnType<typeof Fastify>;
/** 框架在每条路由注册时都会调一次 onRoute——用它拿到完整路由表（不靠内部字段） */
const seen = new Map<string, { method: string; url: string }>();

beforeAll(async () => {
  app = Fastify({ logger: false });
  app.addHook('onRoute', (route) => {
    const methods: string[] = Array.isArray(route.method) ? route.method : String(route.method).split(',').map(m => m.trim());
    for (const method of methods) seen.set(keyOf(method, route.url), { method, url: route.url });
  });
  installSelfRequestGuard(app);
  // 各引擎用一个"什么都能顶替"的空壳：取任何属性、当函数调用都还是它自己。
  // 带标记的请求在入口就被拒，任何处理函数都不会被执行——所以空壳只需要撑过注册阶段
  const anything: any = new Proxy(function () {}, { get: () => anything, apply: () => anything, construct: () => anything });
  registerApiRoutes(app, anything);
  await app.ready();
});
afterAll(async () => {
  await app.close();
  closeDb();
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
});

const SAFE_METHODS = new Set(['GET', 'HEAD']);
const keyOf = (method: string, url: string) => `${method} ${url}`;
/** 路由表里所有 /api 路由（Fastify 会给每条 GET 自动配一条 HEAD，不算在内；通配的 OPTIONS 也不算；退役的接口另有专门用例） */
function apiRoutes(): Array<{ method: string; url: string }> {
  return [...seen.values()]
    .filter(r => r.method !== 'HEAD' && r.method !== 'OPTIONS' && typeof r.url === 'string' && r.url.startsWith('/api/'))
    .filter(r => ROUTE_REGISTRY[keyOf(r.method, r.url)] !== 'retired')
    .sort((a, b) => keyOf(a.method, a.url).localeCompare(keyOf(b.method, b.url)));
}
const registryKeys = Object.keys(ROUTE_REGISTRY).sort();

describe('路由清单与分级', () => {
  it('每一条 /api 路由都在登记表里（新接口请先登记 read / write）', () => {
    const registered = new Set(registryKeys);
    const missing = apiRoutes().filter(r => !registered.has(keyOf(r.method, r.url))).map(r => keyOf(r.method, r.url));
    // 失败时把没登记的几行按登记表的格式原样打出来，照着定级贴进去即可
    expect(missing.map(k => `    '${k}': 'read' | 'write',`)).toEqual([]);
  });

  it('登记表里没有已经不存在的路由（删了接口要顺手删登记）', () => {
    const actual = new Set(apiRoutes().map(r => keyOf(r.method, r.url)));
    expect(registryKeys.filter(k => !actual.has(k))).toEqual([]);
  });

  it('分级与方法一致：read 只能是 GET；POST / PUT / PATCH / DELETE 一律是 write', () => {
    const wrong: string[] = [];
    for (const r of apiRoutes()) {
      const cls = ROUTE_REGISTRY[keyOf(r.method, r.url)];
      const shouldBeRead = SAFE_METHODS.has(r.method);
      if ((cls === 'read') !== shouldBeRead) wrong.push(`${keyOf(r.method, r.url)} 登记为 ${cls}`);
    }
    expect(wrong).toEqual([]);
  });

  it('登记表覆盖的是全部写接口（前提：数量对得上，下面的逐条检查才不是空转）', () => {
    const writes = apiRoutes().filter(r => !SAFE_METHODS.has(r.method));
    expect(writes.length).toBeGreaterThan(40);
    expect(registryKeys.filter(k => ROUTE_REGISTRY[k] === 'write')).toHaveLength(writes.length);
  });

  it('所有 write 路由都拒绝运行时带自我标记的请求：403 + SELF_REQUEST_BLOCKED（新加的写接口默认受保护）', async () => {
    const failures: string[] = [];
    for (const r of apiRoutes().filter(r => !SAFE_METHODS.has(r.method))) {
      const url = r.url.replace(/:[A-Za-z_]+/g, 'x').replace(/\*/g, 'x');
      const res = await app.inject({
        method: r.method as any, url, headers: { [SELF_STAMP_HEADER]: 'anything', 'content-type': 'application/json' }, payload: {},
      });
      let code: unknown;
      try { code = res.json().code; } catch { /* */ }
      if (res.statusCode !== 403 || code !== SELF_REQUEST_BLOCKED_CODE) failures.push(`${keyOf(r.method, r.url)} → ${res.statusCode} ${String(code)}`);
    }
    expect(failures).toEqual([]);
  });

  it('read 路由不误伤带标记的请求（读照常放行）', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/health', headers: { [SELF_STAMP_HEADER]: 'anything' } });
    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe('healthy');
  });
});

// ─── 结构：路由只能从一处注册 ───
// 上面的逐条检查只看得见"经 registerApiRoutes 注册的路由"。要是有谁在别的文件里直接挂了一条，
// 它就既不在清单里、也没人要求它定级——所以源码里的路由声明也要守住。

const SRC_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const ROUTE_DECLARATION = /\bapp\.(get|post|put|patch|delete)\(\s*['"`]/g;

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__tests__' || entry.name === 'node_modules') continue;
      out.push(...sourceFiles(full));
    } else if (entry.name.endsWith('.ts') && !/\.test\.ts$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}
/** 声明了路由的源码文件（相对 src 的路径，统一成正斜杠） */
function filesDeclaringRoutes(): string[] {
  return sourceFiles(SRC_ROOT)
    .filter(f => { ROUTE_DECLARATION.lastIndex = 0; return ROUTE_DECLARATION.test(readFileSync(f, 'utf8')); })
    .map(f => relative(SRC_ROOT, f).split(sep).join('/'))
    .sort();
}
const rel = (p: string) => relative(SRC_ROOT, p).split(sep).join('/');

describe('路由清单与分级：结构', () => {
  const declaring = filesDeclaringRoutes();
  const entryFile = rel(fileURLToPath(new URL('../index.ts', import.meta.url)));          // api/index.ts（注册入口）
  const serverEntry = rel(fileURLToPath(new URL('../../index.ts', import.meta.url)));      // src/index.ts（服务入口）

  it('前提：源码里确实有声明路由的文件（下面的检查不是空转）', () => {
    expect(declaring.length).toBeGreaterThan(10);
  });

  it('路由只在 api/ 下的路由文件里声明（别的文件直接挂一条 → 这里红）', () => {
    const stray = declaring.filter(f => !/^api\/[\w.-]+\.routes\.ts$/.test(f) && f !== serverEntry);
    expect(stray).toEqual([]);
  });

  it('每个声明了路由的文件都接进了注册入口 api/index.ts（新建了路由文件忘了接入 → 红）', () => {
    const wiring = readFileSync(join(SRC_ROOT, entryFile), 'utf8');
    const routeFiles = declaring.filter(f => f !== serverEntry);
    const unwired = routeFiles.filter(f => !wiring.includes(`'./${basename(f, '.ts')}.js'`));
    expect(unwired).toEqual([]);
  });

  it('服务入口不直接声明 /api 路由（只留 WebSocket 那一条）', () => {
    const text = readFileSync(join(SRC_ROOT, serverEntry), 'utf8');
    const direct = [...text.matchAll(/\bapp\.(get|post|put|patch|delete)\(\s*(['"`])([^'"`]*)\2/g)].map(m => `${m[1].toUpperCase()} ${m[3]}`);
    expect(direct.filter(k => k.includes(' /api/'))).toEqual([]);
  });
});

// ─── 信任模型文档：中英两份都在，说法与这里逐条核对的事实一致 ───
// README 的「安全边界与信任模型」写着"每条接口都登记为读 / 写，所有写接口都必须拒绝带标记的请求"——
// 上面的用例就是这句话的依据。这一条只确认文档没有掉：两份 README 都得有这一节，并且提到的几样东西还在。

describe('README 的「安全边界与信任模型」与实现对得上', () => {
  const REPO_ROOT = fileURLToPath(new URL('../../../../../', import.meta.url));
  const read = (rel: string) => readFileSync(join(REPO_ROOT, rel), 'utf8');

  it('中英两份 README 都有这一节，且都写明：只监听本机地址、接口没有账号体系、写接口拒绝带标记的请求、没有跳过证书校验的开关', () => {
    const zh = read('README.md');
    const en = read('README.en.md');
    expect(zh).toContain('## 安全边界与信任模型');
    expect(en).toContain('## Security Boundary & Trust Model');
    const section = (text: string, start: string, end: string) => {
      const i = text.indexOf(start);
      const j = text.indexOf(end, i);
      expect(i).toBeGreaterThanOrEqual(0);
      expect(j).toBeGreaterThan(i);
      return text.slice(i, j);
    };
    const zhSection = section(zh, '## 安全边界与信任模型', '## 局限性');
    const enSection = section(en, '## Security Boundary & Trust Model', '## Limitations');
    for (const needle of ['127.0.0.1', '自我标记', '没有账号体系', '一次性令牌', '证书校验', 'docs/VERIFICATION.md', 'SECURITY.md']) {
      expect(zhSection, needle).toContain(needle);
    }
    for (const needle of ['127.0.0.1', 'self-stamp', 'no accounts', 'one-time token', 'certificate verification', 'docs/VERIFICATION.md', 'SECURITY.md']) {
      expect(enSection, needle).toContain(needle);
    }
  });

  it('这一节指向的三份文档都在仓库里', () => {
    for (const rel of ['docs/VERIFICATION.md', 'SECURITY.md', 'CONTRIBUTING.md']) {
      expect(existsSync(join(REPO_ROOT, rel)), rel).toBe(true);
      expect(read(rel).trim().length, rel).toBeGreaterThan(200);
    }
  });
});
