import { createRequire } from 'node:module';

/**
 * 进程身份（2026-12-25）
 *
 * 健康接口据此回答三个问题：答话的是哪个进程（pid）、什么时候起的（startedAt）、跑的是哪一版构建（build）。
 * 起因是自己问过"3001 上跑的是不是新构建"——以前只有版本号，版本号没变的时候分不出来。
 *
 * 构建身份由 scripts/write-build-info.mjs 在构建时写进 dist/build-info.json。拿不到的事实一律是 null，
 * 显示的一方如实说"未知"——不拿别的值顶替，也不在运行时去读 git（那会把旧构建说成新提交）。
 */

export interface BuildInfo {
  /** 构建时 HEAD 的完整提交号；拿不到 → null（源码直接运行、不在 git 仓库里、或构建脚本没跑） */
  commit: string | null;
  /** 构建时已跟踪的文件有没有未提交的改动；拿不到 → null */
  dirty: boolean | null;
  /** 构建时刻（ISO）；拿不到 → null */
  builtAt: string | null;
}

export const UNKNOWN_BUILD: Readonly<BuildInfo> = Object.freeze({ commit: null, dirty: null, builtAt: null });

/** 把构建脚本写的 JSON 规范化：哪一项缺了或类型不对，哪一项就是 null（不拿别的值顶替） */
export function normalizeBuildInfo(raw: unknown): BuildInfo {
  if (!raw || typeof raw !== 'object') return { ...UNKNOWN_BUILD };
  const r = raw as Record<string, unknown>;
  const text = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
  const builtAt = text(r.builtAt);
  return {
    // 7~40 位十六进制：浅克隆 / 截短的提交号也认；带前缀或别的输出混进来的不认
    commit: typeof r.commit === 'string' && /^[0-9a-f]{7,40}$/.test(r.commit.trim()) ? r.commit.trim() : null,
    dirty: typeof r.dirty === 'boolean' ? r.dirty : null,
    builtAt: builtAt !== null && Number.isFinite(Date.parse(builtAt)) ? builtAt : null,
  };
}

const cache = new Map<string, BuildInfo>();

/**
 * 按一个模块的位置读它上一级目录里的 build-info.json（dist/services/xxx.js → dist/build-info.json）。
 * 读到了就记住（同一个位置只读一次）；没有这个文件（源码直接运行）→ 全是 null，且不记住——
 * 文件之后才出现（边跑边构建）时下一次能读到。
 */
export function loadBuildInfo(moduleUrl: string): BuildInfo {
  const key = String(moduleUrl);
  const hit = cache.get(key);
  if (hit) return hit;
  let raw: unknown = null;
  try {
    raw = createRequire(key)('../build-info.json');
  } catch {
    /* 没有这个文件：源码直接运行，或构建脚本没跑 */
  }
  if (raw === null || raw === undefined) return { ...UNKNOWN_BUILD };
  const info = normalizeBuildInfo(raw);
  cache.set(key, info);
  return info;
}

let current: BuildInfo | null = null;

/** 本进程的构建身份 */
export function getBuildInfo(): BuildInfo {
  if (!current) current = loadBuildInfo(import.meta.url);
  return current;
}

/** 进程启动时刻（ISO）：用"现在 − 进程已经运行的秒数"算，与这个模块什么时候被加载无关 */
export function processStartedAt(now: number = Date.now(), uptimeSec: number = process.uptime()): string {
  return new Date(now - uptimeSec * 1000).toISOString();
}

/** 给人看的一句（日志与启动器用）：短提交号 + 有没有未提交的改动；拿不到就说不知道、并说清为什么 */
export function describeBuild(info: BuildInfo): string {
  if (!info.commit) return '未知（源码直接运行，或不在 git 仓库里）';
  return `${info.commit.slice(0, 7)}${info.dirty === true ? '（含未提交的改动）' : ''}`;
}
