import { config as dotenvConfig, parse as dotenvParse } from 'dotenv';
import { resolve, isAbsolute, dirname, join } from 'path';
import { existsSync, readFileSync } from 'fs';
import type { PlatformConfig } from '../types/index.js';

/**
 * 找「项目根目录」：从起始目录往上，找第一个 package.json 带 workspaces 字段（或名字就是 coral）的目录。
 * 这样无论从仓库根目录还是 packages/server 启动，都能找到同一份 .env / skills/ / data/。
 * 找不到 → null。以前是"找不到就把起始目录当根"——于是在别的目录启动会悄悄新建一个空库（2026-12-25 改，见下方数据目录校验）。
 */
export function findProjectRootOrNull(start: string = process.cwd()): string | null {
  let dir = resolve(start);
  for (;;) {
    const pkg = join(dir, 'package.json');
    if (existsSync(pkg)) {
      try {
        const p = JSON.parse(readFileSync(pkg, 'utf-8'));
        if (p.workspaces || p.name === 'coral') return dir;
      } catch { /* 坏的 package.json 当没有 */ }
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** 当前目录在不在某个项目里（往上找得到项目根） */
export const PROJECT_ROOT_FOUND = findProjectRootOrNull() !== null;
/** 项目根；不在项目里时就是当前目录（兼容原来的取法——各处按"项目根 / 当前目录"拼路径的逻辑不变） */
export const PROJECT_ROOT = findProjectRootOrNull() ?? resolve(process.cwd());

dotenvConfig({ path: resolve(PROJECT_ROOT, '.env') });

function env(key: string, defaultValue: string): string {
  return process.env[key] || defaultValue;
}

// ─── 数据目录启动校验（2026-12-25）──────────────────────────────────────────

export interface DataDirResolution {
  /** 从哪个目录出发解析的 */
  startDir: string;
  /** 数据库文件（绝对路径） */
  databasePath: string;
  /** 数据库所在的目录：记忆、证据、提议、运行设置、急停哨兵都落在它下面 */
  dataDir: string;
  /** 往上找到了项目根 → 就是它；没找到 → null，此时数据目录是从"起始目录"推出来的 */
  projectRoot: string | null;
  /** DATABASE_PATH 是不是显式给的（环境变量或 .env 里写了） */
  explicit: boolean;
  /** 解析的那一刻，数据库文件已经存在（不是这次要新建的） */
  exists: boolean;
}

/** 按"根目录 + 环境变量"解析一个路径：给了（绝对或相对）就按它算；没给按默认的相对路径（相对根目录） */
export function resolvePathFromEnv(root: string, env: NodeJS.ProcessEnv, key: string, defaultRelative: string): string {
  const raw = env[key];
  if (raw && isAbsolute(raw)) return raw;
  return resolve(root, raw || defaultRelative);
}

/**
 * 从一个起始目录出发解析数据目录——和启动时用的是同一套方法（项目根 → .env → DATABASE_PATH，相对路径按根算）。
 * `env` 缺省是当前进程的环境变量；别的入口（自检工具）可以传"按自己那个根读过的 .env 合成"的环境。
 */
export function resolveDataDir(startDir: string, env: NodeJS.ProcessEnv = process.env): DataDirResolution {
  const start = resolve(startDir);
  const projectRoot = findProjectRootOrNull(start);
  const root = projectRoot ?? start;
  const raw = env.DATABASE_PATH;
  const explicit = Boolean(raw);
  const databasePath = resolvePathFromEnv(root, env, 'DATABASE_PATH', './data/coral.db');
  return { startDir: start, databasePath, dataDir: dirname(databasePath), projectRoot, explicit, exists: existsSync(databasePath) };
}

/**
 * 给别的入口用的环境：当前环境变量，叠加"从 startDir 出发找到的那个根的 .env"（已有的键不被覆盖——和启动时一样）。
 * 不动 process.env。
 */
export function envForStartDir(startDir: string, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const root = findProjectRootOrNull(startDir) ?? resolve(startDir);
  const file = join(root, '.env');
  if (!existsSync(file)) return { ...base };
  try {
    return { ...dotenvParse(readFileSync(file, 'utf-8')), ...base };
  } catch {
    return { ...base };
  }
}

export type DataDirVerdict = 'ok' | 'refuse';

/**
 * 只有一种情况拒绝：当前目录不在任何项目里 + 没显式给 DATABASE_PATH + 库文件还不存在——也就是"要在当前目录下面悄悄新建一个数据库"。
 * 在项目里（首装就是在项目根下新建）、显式给了路径、库已经在这儿（之前就在用）、或显式允许 → 放行。
 */
export function dataDirVerdict(r: DataDirResolution, allowNewUnderCwd: boolean = false): DataDirVerdict {
  if (r.projectRoot !== null || r.explicit || r.exists || allowNewUnderCwd) return 'ok';
  return 'refuse';
}

/** 一句话说清：数据在哪、这个位置是怎么来的、库是不是已经存在 */
export function dataDirSummary(r: DataDirResolution): string {
  const origin = r.explicit ? 'DATABASE_PATH 指定' : r.projectRoot ? `项目根 ${r.projectRoot} 下的默认位置` : `当前目录 ${r.startDir} 下的默认位置`;
  return `数据目录 ${r.dataDir}（数据库 ${r.databasePath}；${origin}；${r.exists ? '数据库已存在' : '数据库还不存在，开库时会新建'}）`;
}

/** 拒绝启动时的话：说清在哪、为什么、三条出路 */
export function refusalMessage(r: DataDirResolution): string {
  return [
    dataDirSummary(r),
    '当前目录不在任何项目里（往上找不到带 workspaces 的 package.json），也没有用 DATABASE_PATH 指定数据库。',
    '在这里启动会新建一个空数据库——如果你以为在用另一份数据，任务和配置都会"不见"。',
    '三种做法：① 回到项目根目录或 packages/server 下启动；② 设置 DATABASE_PATH=<数据库文件的绝对路径>；',
    '③ 确实要在这里新建：设置 CORAL_ALLOW_NEW_CWD_DATA=1。',
  ].join('\n');
}

/** 启动那一刻的解析结果（模块加载时算一次） */
export const DATA_DIR = resolveDataDir(process.cwd());

/**
 * 开库之前调用：拒绝就抛错（错误信息就是 refusalMessage）；放行时原样返回解析结果。
 * 每个入口最终都从 store/db.ts 的 getDb() 开库，所以那里也调了它；服务的 main() 在最前面单独调一次，好把话打印清楚。
 */
export function assertDataDirIsIntended(r: DataDirResolution = DATA_DIR, allowNewUnderCwd: boolean = process.env.CORAL_ALLOW_NEW_CWD_DATA === '1'): DataDirResolution {
  if (dataDirVerdict(r, allowNewUnderCwd) === 'refuse') throw new Error(refusalMessage(r));
  return r;
}

/** 平台默认预算 — 也是预算为 0（无上限）时派生子代理 / 团队预算所用的名义量级 */
export const PLATFORM_DEFAULT_BUDGET = { steps: 200, tokens: 10_000_000 } as const;

function envInt(key: string, defaultValue: number): number {
  const v = process.env[key];
  return v ? parseInt(v, 10) : defaultValue;
}

function envBool(key: string, defaultValue: boolean): boolean {
  const v = process.env[key];
  if (!v) return defaultValue;
  return v === 'true' || v === '1';
}

function resolveDir(value: string): string {
  if (isAbsolute(value)) return value;
  return resolve(PROJECT_ROOT, value);
}

/**
 * 默认 LLM 配置（v1.1.0 切换为：阿里云 DashScope Coding · kimi-k2.5）
 */
export const DEFAULT_LLM_BASE_URL = 'https://coding.dashscope.aliyuncs.com/v1';
export const DEFAULT_LLM_MODEL = 'kimi-k2.5';
export const DEFAULT_LLM_PROFILE_NAME = 'DashScope Coding · kimi-k2.5';

/** CORS 允许的来源（M0-6：白名单收敛，替代 v1 的 origin: true 全放行） */
function parseCorsOrigins(raw: string): string[] {
  return raw.split(',').map(s => s.trim()).filter(Boolean);
}

export function loadConfig(): PlatformConfig {
  return {
    port: envInt('PORT', 3001),
    host: env('HOST', '127.0.0.1'),
    databasePath: DATA_DIR.databasePath,
    databasePathExplicit: DATA_DIR.explicit,
    // 运行中用户补充的正文落不落事件（2026-12-25）：默认落——没送达的话丢了还能找回来；
    // 不希望自己的话进事件表的可以关（CORAL_PERSIST_USER_INPUT=false），代价是丢了就找不回来
    persistUserInput: envBool('CORAL_PERSIST_USER_INPUT', true),
    llmBaseUrl: env('LLM_BASE_URL', DEFAULT_LLM_BASE_URL),
    llmApiKey: env('LLM_API_KEY', ''),
    llmModel: env('LLM_MODEL', DEFAULT_LLM_MODEL),
    llmProfileName: env('LLM_PROFILE_NAME', DEFAULT_LLM_PROFILE_NAME),
    llmMaxRetries: envInt('LLM_MAX_RETRIES', 2),
    llmRetryBaseDelayMs: envInt('LLM_RETRY_BASE_DELAY_MS', 500),
    llmMaxOutputTokens: envInt('LLM_MAX_OUTPUT_TOKENS', 8192),
    demoMode: process.argv.includes('--demo') || envBool('CORAL_DEMO_MODE', false),
    shellToolEnabled: envBool('SHELL_TOOL_ENABLED', false),
    mcpStdioEnabled: envBool('MCP_STDIO_ENABLED', true), // 终审 P2：stdio=本机执行权限，默认开（个人工具）但可关
    // 预算默认值的唯一定义是上面的 PLATFORM_DEFAULT_BUDGET；环境变量设了就用环境变量的，没设才落到它。
    // README、.env.example、设置页提示里的"默认多少"由对账脚本照着它查（scripts/reconcile.mts）——这里不再手写一份。
    runMaxSteps: envInt('RUN_MAX_STEPS', PLATFORM_DEFAULT_BUDGET.steps),
    runMaxTokens: envInt('RUN_MAX_TOKENS', PLATFORM_DEFAULT_BUDGET.tokens),
    memoryDir: resolveDir(env('MEMORY_DIR', './data/memory')),
    memoryDistillEnabled: envBool('MEMORY_DISTILL', true),
    corsAllowedOrigins: parseCorsOrigins(
      env('CORS_ALLOWED_ORIGINS', 'http://localhost:5173,http://127.0.0.1:5173')
    ),
    skillsDir: resolveDir(env('SKILLS_DIR', './skills')),
    scenarioPacksDir: resolveDir(env('SCENARIO_PACKS_DIR', './scenario-packs')),
    skillWatcherDebounceMs: envInt('SKILL_WATCHER_DEBOUNCE_MS', 300),
    skillDefaultTimeoutMs: envInt('SKILL_DEFAULT_TIMEOUT_MS', 180000),
    sandboxMode: env('SANDBOX_MODE', 'process') as 'process' | 'docker',
    sandboxTimeoutMs: envInt('SANDBOX_TIMEOUT_MS', 30000),
    sandboxMemoryLimitMb: envInt('SANDBOX_MEMORY_LIMIT_MB', 256),
    sandboxNetworkEnabled: envBool('SANDBOX_NETWORK_ENABLED', true),
    // file_read 每次给多少行 / 列的默认值（模型每次调用可以用参数再调；这里只是不传参数时的起点）
    fileReadMaxRows: Math.min(20000, Math.max(1, envInt('FILE_READ_MAX_ROWS', 200))),
    fileReadMaxCols: Math.min(1024, Math.max(1, envInt('FILE_READ_MAX_COLS', 64))),
    maxConcurrentTasks: envInt('MAX_CONCURRENT_TASKS', 50),
    maxConcurrentAgentsPerTask: envInt('MAX_CONCURRENT_AGENTS_PER_TASK', 10),
    agentDefaultTimeoutMs: envInt('AGENT_DEFAULT_TIMEOUT_MS', 300000),
    agentMaxRetries: envInt('AGENT_MAX_RETRIES', 2),
    humanGateTimeoutMs: envInt('HUMAN_GATE_TIMEOUT_MS', 86400000),
    humanGateAutoReject: envBool('HUMAN_GATE_AUTO_REJECT', true),
  };
}

export const platformConfig = loadConfig();
