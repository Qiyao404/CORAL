/**
 * 进程身份（2026-12-25）：设置页"平台配置"卡片里多出的两行——构建（哪一版提交、有没有未提交的改动、什么时候构建的）
 * 与进程（进程号、启动时刻）。数据来自健康接口 GET /api/health 的 pid / startedAt / build。
 *
 * 文案规矩（工作规矩第 23 条）：拿不到的事实如实说"未知"；改动状态拿不到就不写（不默认说"干净"）；
 * 老版本的服务没有这些字段 → 返回 null，卡片里不显示这两行（不编一行"未知"占位）。
 */

export interface Identity {
  /** 构建时 HEAD 的提交号；拿不到 → null */
  commit: string | null;
  /** 构建时已跟踪的文件有没有未提交的改动；拿不到 → null */
  dirty: boolean | null;
  /** 构建时刻（ISO）；拿不到 → null */
  builtAt: string | null;
  pid: number | null;
  /** 进程启动时刻（ISO）；拿不到 → null */
  startedAt: string | null;
}

/** 与界面的 t() 同一种签名：键 + 可选的占位符值 */
export type Translate = (key: string, vars?: Record<string, string | number>) => string;

const COMMIT = /^[0-9a-f]{7,40}$/;
const isoOrNull = (v: unknown): string | null => (typeof v === 'string' && Number.isFinite(Date.parse(v)) ? v : null);
const when = (iso: string | null): string | null => (iso ? new Date(iso).toLocaleString() : null);

/** 从健康接口的返回里取身份。没有进程号、也没有 build → null */
export function deriveIdentity(health: unknown): Identity | null {
  if (!health || typeof health !== 'object') return null;
  const h = health as Record<string, unknown>;
  const build = h.build && typeof h.build === 'object' ? (h.build as Record<string, unknown>) : {};
  const pid = Number.isInteger(h.pid) ? (h.pid as number) : null;
  if (pid === null && Object.keys(build).length === 0) return null;
  const commit = typeof build.commit === 'string' ? build.commit.trim() : '';
  return {
    commit: COMMIT.test(commit) ? commit : null,
    dirty: typeof build.dirty === 'boolean' ? build.dirty : null,
    builtAt: isoOrNull(build.builtAt),
    pid,
    startedAt: isoOrNull(h.startedAt),
  };
}

/** "构建"一行：短提交号 · 有未提交的改动（有的话才写）· 构建时刻（拿得到才写）；没有提交号 → 未知 */
export function buildText(identity: Identity, t: Translate): string {
  if (!identity.commit) return t('settings.platform.buildUnknown');
  const parts = [identity.commit.slice(0, 7)];
  if (identity.dirty === true) parts.push(t('settings.platform.buildDirty'));
  const built = when(identity.builtAt);
  if (built) parts.push(built);
  return parts.join(' · ');
}

/** "进程"一行：进程号 · 启动时刻；两样都拿不到 → 未知 */
export function processText(identity: Identity, t: Translate): string {
  const started = when(identity.startedAt);
  if (identity.pid === null && started === null) return t('settings.platform.processUnknown');
  const parts: string[] = [];
  if (identity.pid !== null) parts.push(t('settings.platform.pid', { pid: identity.pid }));
  if (started) parts.push(t('settings.platform.startedAt', { time: started }));
  return parts.join(' · ');
}
