import { getDb } from '../store/db.js';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { nanoid } from 'nanoid';

/**
 * M3-5：TriggerService — 个人 agent 的自动化入口（D21）。
 *
 *  · schedules 表三种子：interval（每 N 秒）/ cron（5 段）/ webhook（POST /api/hooks/:id）
 *  · action：{ mode: 'free', goal } 或 { mode: 'graph', graph: <yaml>, goal?, workspaceId? }
 *    — fire 即创建 run（执行交给 RunEngine/GraphRunService，服务本身不执行）
 *  · 调度循环：60s 一拍扫 due 的 interval/cron（时间驱动天然周期检查，非 v1 的忙等轮询）；
 *    webhook 由路由直接 fire（带 body 注入 goal 模板）
 *  · 安全：webhook id 是不可枚举的 nanoid；触发记录 fire_count/last_fired_at/last_error
 */

export type TriggerKind = 'interval' | 'cron' | 'webhook';

export interface TriggerAction {
  mode: 'free' | 'graph';
  goal: string;
  graph?: string;      // mode=graph 时的 YAML
  workspaceId?: string;
  /**
   * 续写既有会话（持久 inbox 语义）：提供时 fire 不开新对话，而是把 goal 作为
   * 新消息投递到该会话——从其最近 checkpoint 续接上下文（cron 报告/巡检落同一对话线）。
   */
  sessionId?: string;
  /** 从对话创建的独立计划，每次只带入确认过的要求。 */
  freshSession?: boolean;
}

export interface ScheduleRow {
  id: string;
  name: string;
  enabled: number;
  kind: TriggerKind;
  spec: string;         // interval: 秒数；cron: 表达式；webhook: 空
  action_json: string;
  last_fired_at: string | null;
  next_fire_at: string | null;
  fire_count: number;
  last_error: string | null;
  created_at: string;
  updated_at: string;
  /** 最近一次真正发射出来的 run（防重叠：它还活着就跳过下一次） */
  last_run_id?: string | null;
  /** 单轮时限（分钟）；NULL = 不限 */
  max_duration_min?: number | null;
  /** web 钩子的验签密钥（B13）；NULL = 不验签。只在服务内部用，接口响应里不带（只报 hasSecret） */
  webhook_secret?: string | null;
  /** 回声抑制窗口（秒，B13）；NULL / 0 = 不抑制（默认关 — 老行为不变，按钩子自愿开启） */
  echo_window_sec?: number | null;
}

/** 对外形状：不带密钥本体，只报有没有 */
export type ScheduleView = Omit<ScheduleRow, 'webhook_secret'> & { hasSecret: boolean };

export const HOOK_SIGNATURE_HEADER = 'x-coral-signature';
/** 回声窗口的默认值：不抑制（要用的钩子自己设） */
export const DEFAULT_ECHO_WINDOW_SEC = 0;
const SECRET_MIN = 8;
const SECRET_MAX = 128;
const ECHO_WINDOW_MAX = 86_400;

export type TriggerExecutionStatus = 'started' | 'skipped' | 'failed' | 'timed_out';

/** 逐次执行记录：这一次是发射了、跳过了、失败了，还是超时被取消 */
export interface TriggerExecution {
  id: string;
  scheduleId: string;
  firedAt: string;
  runId: string | null;
  status: TriggerExecutionStatus;
  detail: string | null;
  /** 只在超时被取消时有值：时限是多少毫秒 */
  durationMs: number | null;
}

/** 超过单轮时限被取消时，写进 run 取消事件的原因标识 */
export const TRIGGER_TIME_LIMIT_REASON = 'trigger_time_limit';
/** 单轮时限的合法范围（分钟） */
export const MAX_DURATION_MIN_LIMIT = 1440;
/** 每个触发器保留多少条执行记录 */
const EXECUTIONS_KEPT = 200;

export interface FireContext {
  /** RunEngine.startRun（free）与 GraphRunService.startGraphRun（graph） */
  startRun: (action: TriggerAction, vars: Record<string, any>) => Promise<{ runId: string }>;
  /** 上一轮的 run 还在跑吗（防重叠）。不提供 = 不做重叠检查 */
  isRunActive?: (runId: string) => boolean;
  /**
   * 某个会话里是否已经有任务在跑。续写同一个会话的触发器（带 sessionId）不能并发——
   * 两个任务同时从同一段上下文往外写，对话线会搅在一起。原有的防重叠只看"这个触发器自己上一轮"，
   * 这里补上"别的触发器 / 用户在这个会话里发起的任务"。不提供 = 不做这项检查
   */
  isSessionActive?: (sessionId: string) => boolean;
  /**
   * 超过单轮时限：按取消收尾并标明原因。返回 true = 这次确实取消了（run 当时还活着）；
   * 已经结束的 run 返回 false。不提供 = 时限不起作用。
   */
  cancelRun?: (runId: string, reason: string) => boolean;
}

function nowIso() { return new Date().toISOString(); }
function stmt(sql: string) { return getDb().prepare(sql); }

/** "这次没触发、稍后再试"的两种原因（接口回 409 时带的码） */
export type TriggerSkipReason = 'TRIGGER_OVERLAP_SKIPPED' | 'TRIGGER_ECHO_SUPPRESSED';

/** 密钥的合法取值：不填 / null / 空 = 不验签；填了必须 8–128 字符 */
function secretProblemOf(secret: unknown): string | null {
  if (secret === undefined || secret === null || secret === '') return null;
  if (typeof secret !== 'string') return '密钥必须是字符串';
  if (secret.length < SECRET_MIN || secret.length > SECRET_MAX) return `验签密钥须为 ${SECRET_MIN}–${SECRET_MAX} 个字符`;
  return null;
}

/** 回声窗口的合法取值：不填 = 默认；填了必须 0–86400 的整数秒（0 = 不抑制） */
function echoWindowProblemOf(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  return Number.isInteger(v) && (v as number) >= 0 && (v as number) <= ECHO_WINDOW_MAX ? null : `回声窗口须为 0–${ECHO_WINDOW_MAX} 的整数秒（0 = 不抑制）`;
}

/** 目标的指纹：首尾与连续空白差异不算"不同内容" */
function goalFingerprint(goal: string): string {
  return createHash('sha256').update(goal.trim().replace(/\s+/g, ' ')).digest('hex');
}

/**
 * 验签：签名头形如 sha256=<64 位十六进制>，对"原始正文字节"做 HMAC-SHA256；比较用恒定时间。
 * 没带 / 格式不对 / 不匹配 分开说，调用方好排查。
 */
export function verifyHookSignature(secret: string, rawBody: Buffer, signature: string | undefined): { ok: true } | { ok: false; reason: string } {
  if (!signature) return { ok: false, reason: '没带签名' };
  const m = /^sha256=([0-9a-f]{64})$/i.exec(signature.trim());
  if (!m) return { ok: false, reason: '签名格式不对' };
  const expected = createHmac('sha256', secret).update(rawBody).digest();
  const given = Buffer.from(m[1], 'hex');
  return timingSafeEqual(expected, given) ? { ok: true } : { ok: false, reason: '签名不匹配' };
}
/** 单轮时限的合法取值：不填 / null = 不限；填了必须是 1–1440 的整数分钟 */
function isValidMaxDuration(minutes: number | null | undefined): boolean {
  if (minutes === undefined || minutes === null) return true;
  return Number.isInteger(minutes) && minutes >= 1 && minutes <= MAX_DURATION_MIN_LIMIT;
}

/** cron 5 段（分 时 日 月 周）→ 下一触发时间；支持 * / 数字 , - （够用的子集，无 L W 等扩展） */
export function nextCronTime(expr: string, from = new Date()): Date | null {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return null;
  const ranges: Array<[number, number]> = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 6]];
  const fields = parts.map((p, i) => parseField(p, ranges[i]));
  if (fields.some(f => f === null)) return null;

  // 从下一分钟开始逐分钟前进（上限 366 天 — 个人调度足够）
  // 日(DOM)与周(DOW)字段：标准 cron 语义 — 两者都受限(*)时取 OR；其一受限时取 AND
  // 终审 P1 修复：取值域是 1-31，原 !has(0) 恒真导致"每周一"变"每天"
  const domRestricted = fields[2]!.size < 31;
  const dowRestricted = fields[4]!.size < 7;
  const useOr = domRestricted && dowRestricted;
  const t = new Date(from);
  t.setSeconds(0, 0);
  t.setMinutes(t.getMinutes() + 1);
  for (let i = 0; i < 366 * 24 * 60; i++) {
    const dom = fields[2]!.has(t.getDate());
    const dow = fields[4]!.has(t.getDay());
    const dayMatch = useOr ? (dom || dow) : (dom && dow);
    if (
      fields[0]!.has(t.getMinutes()) &&
      fields[1]!.has(t.getHours()) &&
      fields[3]!.has(t.getMonth() + 1) &&
      dayMatch
    ) return t;
    t.setMinutes(t.getMinutes() + 1);
  }
  return null;
}

function parseField(field: string, [lo, hi]: [number, number]): Set<number> | null {
  const out = new Set<number>();
  for (const chunk of field.split(',')) {
    const m = chunk.match(/^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/);
    if (!m) return null;
    const [, base, stepStr] = m;
    const step = stepStr ? parseInt(stepStr, 10) : 1;
    if (step < 1) return null;
    let start = lo, end = hi;
    if (base !== '*') {
      const [a, b] = base.split('-').map(Number);
      start = b !== undefined ? a : a;
      end = b !== undefined ? b : a;
      if (start < lo || end > hi || start > end) return null;
    }
    for (let v = start; v <= end; v += step) out.add(v);
  }
  return out;
}

export class TriggerService {
  private ctx: FireContext | null = null;
  private timer: NodeJS.Timeout | null = null;
  /** 单轮时限的定时器（服务停掉时一并清掉） */
  private deadlines = new Set<NodeJS.Timeout>();
  /** 回声抑制（B13）：每个 web 钩子上一轮真正发射时的目标指纹与时间（进程内；重启后从头算） */
  private lastWebhookGoal = new Map<string, { hash: string; at: number }>();
  private now: () => number;

  constructor(opts: { now?: () => number } = {}) {
    this.now = opts.now ?? (() => Date.now());
  }

  /** 注入 run 启动器（index.ts 接线时调用 — 服务不依赖具体引擎） */
  bind(ctx: FireContext): void {
    this.ctx = ctx;
  }

  startLoop(intervalMs = 60_000): void {
    if (this.timer) return;
    // tick 内部数据库操作可能抛异常（SQLite 锁/损坏行）——必须捕获，
    // 否则 setInterval 回调里的未处理 rejection 会击穿 Node.js 进程
    this.timer = setInterval(() => {
      this.tick().catch(err => {
        console.warn(`[触发器] tick 异常（不影响调度循环）: ${err?.message ?? err}`);
      });
    }, intervalMs);
    this.timer.unref?.();
  }

  stopLoop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const t of this.deadlines) clearTimeout(t);
    this.deadlines.clear();
  }

  // ─── CRUD ───

  /** 对外的形状：不带密钥本体，只报有没有 */
  private toView(row: ScheduleRow | null): ScheduleView | null {
    if (!row) return null;
    const { webhook_secret, ...rest } = row;
    void webhook_secret;
    return { ...rest, hasSecret: Boolean(webhook_secret) };
  }

  list(): ScheduleView[] {
    return (stmt(`SELECT * FROM schedules ORDER BY created_at DESC`).all() as ScheduleRow[]).map(r => this.toView(r)!);
  }

  get(id: string): ScheduleView | null {
    return this.toView(this.rowOf(id));
  }

  /** 原始行（含密钥）：只在服务内部用 */
  private rowOf(id: string): ScheduleRow | null {
    return (stmt(`SELECT * FROM schedules WHERE id = ?`).get(id) as ScheduleRow) ?? null;
  }

  create(input: {
    name: string;
    kind: TriggerKind;
    spec: string;
    action: TriggerAction;
    /** 单轮时限（分钟，1–1440）；不填 = 不限 */
    maxDurationMin?: number | null;
    /** web 钩子的验签密钥（8–128 字符，B13）；不填 = 不验签 */
    secret?: string | null;
    /** 回声抑制窗口（秒，0–86400，B13）；不填 = 不抑制；0 = 不抑制 */
    echoWindowSec?: number | null;
  }): { ok: boolean; message: string; schedule?: ScheduleView } {
    if (!input.name?.trim()) return { ok: false, message: '名称必填' };
    if (!isValidMaxDuration(input.maxDurationMin)) {
      return { ok: false, message: `单轮时限须为 1–${MAX_DURATION_MIN_LIMIT} 的整数分钟（留空 = 不限）` };
    }
    const secretProblem = secretProblemOf(input.secret);
    if (secretProblem) return { ok: false, message: secretProblem };
    const echoProblem = echoWindowProblemOf(input.echoWindowSec);
    if (echoProblem) return { ok: false, message: echoProblem };
    // 校验 spec
    if (input.kind === 'interval') {
      const sec = parseInt(input.spec, 10);
      if (!Number.isInteger(sec) || sec < 60) return { ok: false, message: 'interval 须为 ≥60 的整数秒（防误配高频）' };
    } else if (input.kind === 'cron') {
      if (!nextCronTime(input.spec)) return { ok: false, message: 'cron 表达式非法（5 段：分 时 日 月 周，支持 * , - /）' };
    } else if (input.kind === 'webhook') {
      // spec 留空（id 即密钥）
    }
    if (!input.action?.goal?.trim()) return { ok: false, message: 'action.goal 必填' };
    if (input.action.mode === 'graph' && !input.action.graph?.trim()) {
      return { ok: false, message: 'graph 模式需要 action.graph（YAML）' };
    }
    if (input.action.freshSession && (input.kind !== 'cron' || input.action.mode !== 'free' ||
      input.action.sessionId || input.action.workspaceId || input.action.freshSession !== true)) {
      return { ok: false, message: '独立计划不支持绑定历史会话或工作区' };
    }
    // 续写会话：sessionId 形如 sess_xxx（软校验 — 不存在时 fire 会开新对话线，创建期不阻断）
    if (input.action.sessionId && !/^[a-zA-Z0-9_-]{4,64}$/.test(input.action.sessionId)) {
      return { ok: false, message: 'action.sessionId 格式非法（4-64 位字母/数字/-/_）' };
    }

    const id = input.kind === 'webhook' ? `hook_${nanoid(12)}` : `sch_${nanoid(10)}`;
    const ts = nowIso();
    const next = this.computeNext(input.kind, input.spec);
    stmt(`INSERT INTO schedules (id, name, enabled, kind, spec, action_json, next_fire_at, created_at, updated_at, max_duration_min, webhook_secret, echo_window_sec)
          VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      id, input.name.trim(), input.kind,
      input.kind === 'webhook' ? '' : input.spec,
      JSON.stringify(input.action),
      next ? next.toISOString() : null, ts, ts,
      input.maxDurationMin ?? null,
      input.kind === 'webhook' && input.secret ? input.secret : null,
      input.kind === 'webhook' ? (input.echoWindowSec ?? DEFAULT_ECHO_WINDOW_SEC) : null
    );
    return { ok: true, message: `已创建 ${id}`, schedule: this.get(id)! };
  }

  /** 原位更新，保留启停、执行历史和防重叠用的上一轮编号。 */
  editRepeat(id: string, name: string, spec: string, goal: string) {
    const row = this.get(id);
    if (!row || row.kind !== 'cron' || JSON.parse(row.action_json).freshSession !== true) return false;
    const next = nextCronTime(spec);
    if (!next || !name.trim() || !goal.trim()) return false;
    const action: TriggerAction = { mode: 'free', goal: goal.trim(), freshSession: true };
    stmt('UPDATE schedules SET name = ?, spec = ?, action_json = ?, next_fire_at = ?, updated_at = ? WHERE id = ?')
      .run(name.trim(), spec, JSON.stringify(action), row.enabled ? next.toISOString() : null, nowIso(), id);
    return true;
  }

  /** 改 web 钩子的两道护栏（B13）：补设 / 清掉密钥（null = 清掉）、改回声窗口（0 = 不抑制）。只对 webhook 有效 */
  setWebhookGuard(id: string, change: { secret?: string | null; echoWindowSec?: number | null }): { ok: boolean; message: string } {
    const row = this.rowOf(id);
    if (!row) return { ok: false, message: '触发器不存在' };
    if (row.kind !== 'webhook') return { ok: false, message: '只有 web 钩子有验签与回声抑制' };
    if (change.secret !== undefined) {
      const problem = secretProblemOf(change.secret);
      if (problem) return { ok: false, message: problem };
      stmt(`UPDATE schedules SET webhook_secret = ?, updated_at = ? WHERE id = ?`).run(change.secret || null, nowIso(), id);
    }
    if (change.echoWindowSec !== undefined) {
      const problem = echoWindowProblemOf(change.echoWindowSec);
      if (problem) return { ok: false, message: problem };
      stmt(`UPDATE schedules SET echo_window_sec = ?, updated_at = ? WHERE id = ?`).run(change.echoWindowSec, nowIso(), id);
      this.lastWebhookGoal.delete(id); // 窗口变了，上一轮的回声记录不再作数
    }
    return { ok: true, message: change.secret !== undefined ? (change.secret ? '已设验签密钥' : '已取消验签') : `回声窗口已设为 ${change.echoWindowSec} 秒` };
  }

  /** 改单轮时限：分钟数；null = 不限 */
  setMaxDuration(id: string, minutes: number | null): { ok: boolean; message: string } {
    const row = this.get(id);
    if (!row) return { ok: false, message: '触发器不存在' };
    if (!isValidMaxDuration(minutes)) {
      return { ok: false, message: `单轮时限须为 1–${MAX_DURATION_MIN_LIMIT} 的整数分钟（留空 = 不限）` };
    }
    stmt(`UPDATE schedules SET max_duration_min = ?, updated_at = ? WHERE id = ?`).run(minutes ?? null, nowIso(), id);
    return { ok: true, message: minutes ? `单轮时限已设为 ${minutes} 分钟` : '已取消单轮时限' };
  }

  /** 某个触发器的逐次执行记录（新的在前；默认 20 条，最多保留数） */
  listExecutions(scheduleId: string, limit = 20): TriggerExecution[] {
    const rows = stmt(`SELECT * FROM trigger_executions WHERE schedule_id = ? ORDER BY fired_at DESC, rowid DESC LIMIT ?`)
      .all(scheduleId, Math.max(1, Math.min(Math.trunc(limit) || 20, EXECUTIONS_KEPT))) as Array<any>;
    return rows.map(r => ({
      id: r.id, scheduleId: r.schedule_id, firedAt: r.fired_at, runId: r.run_id ?? null,
      status: r.status, detail: r.detail ?? null, durationMs: r.duration_ms ?? null,
    }));
  }

  setEnabled(id: string, enabled: boolean): { ok: boolean; message: string } {
    const row = this.get(id);
    if (!row) return { ok: false, message: '触发器不存在' };
    const next = enabled ? this.computeNext(row.kind, row.spec) : null;
    stmt(`UPDATE schedules SET enabled = ?, next_fire_at = ?, updated_at = ? WHERE id = ?`)
      .run(enabled ? 1 : 0, next ? next.toISOString() : null, nowIso(), id);
    return { ok: true, message: enabled ? '已启用' : '已停用' };
  }

  remove(id: string): { ok: boolean; message: string } {
    const info = stmt(`DELETE FROM schedules WHERE id = ?`).run(id);
    return info.changes > 0 ? { ok: true, message: '已删除' } : { ok: false, message: '触发器不存在' };
  }

  // ─── 触发 ───

  /** 调度循环一拍：扫 due 的 interval/cron 并 fire */
  async tick(now = new Date()): Promise<number> {
    if (!this.ctx) return 0;
    const due = (stmt(`SELECT * FROM schedules WHERE enabled = 1 AND kind IN ('interval','cron') AND next_fire_at IS NOT NULL AND next_fire_at <= ?`)
      .all(now.toISOString()) as ScheduleRow[]);
    let fired = 0;
    for (const row of due) {
      const result = await this.fire(row, {});
      if (result.runId) fired++;
    }
    return fired;
  }

  /**
   * webhook 入站：POST /api/hooks/:id → fire（body 变量注入 goal 模板）。
   * 验签（B13）：设了密钥就必须带对签名（meta.signature = 请求头 x-coral-signature；meta.rawBody = 原始正文字节）；
   * 没设密钥维持原样。回声与重叠都返回专门的码，调用方据此回 409（稍后再试）。
   */
  async fireWebhook(
    id: string,
    body: Record<string, any>,
    meta: { rawBody?: Buffer; signature?: string } = {},
  ): Promise<{ ok: boolean; message: string; runId?: string; code?: 'HOOK_SIGNATURE_INVALID' | TriggerSkipReason }> {
    const row = this.rowOf(id);
    if (!row || row.kind !== 'webhook') return { ok: false, message: 'webhook 不存在' };
    if (!row.enabled) return { ok: false, message: 'webhook 已停用' };
    if (row.webhook_secret) {
      const verdict = verifyHookSignature(row.webhook_secret, meta.rawBody ?? Buffer.from(JSON.stringify(body)), meta.signature);
      if (!verdict.ok) {
        return {
          ok: false,
          code: 'HOOK_SIGNATURE_INVALID',
          message: `验签失败：${verdict.reason}。签名放在请求头 ${HOOK_SIGNATURE_HEADER}，格式 sha256=<HMAC-SHA256(密钥, 原始正文) 的十六进制>`,
        };
      }
    }
    const result = await this.fire(row, { body });
    if (result.runId) return { ok: true, message: '已触发', runId: result.runId };
    return { ok: false, message: result.message, ...(result.reason ? { code: result.reason } : {}) };
  }

  /** 回声（B13）：窗口内同一钩子送来与上一轮发射时完全相同的目标。窗口没设 / ≤ 0 = 不抑制（默认） */
  private isEcho(row: ScheduleRow, goal: string): boolean {
    const window = row.echo_window_sec ?? DEFAULT_ECHO_WINDOW_SEC;
    if (!(window > 0)) return false;
    const prev = this.lastWebhookGoal.get(row.id);
    if (!prev) return false;
    return prev.hash === goalFingerprint(goal) && this.now() - prev.at < window * 1000;
  }

  /**
   * 发射一次。护栏：
   *  ① 上一轮的 run 还活着 → 跳过这一次（记一条"因重叠跳过"，下次时间照常推进）；
   *  ①′ 要续写的会话里已经有任务在跑（别的触发器 / 用户发起的）→ 同样跳过；
   *  ①″ 回声：窗口内同一钩子送来完全相同的内容（B13）→ 跳过并留痕；
   *  ② 每次发射（成功 / 跳过 / 失败）都记一条执行记录；
   *  ③ 设了单轮时限 → 到点还在跑就取消，记录标为超时。
   */
  private async fire(row: ScheduleRow, vars: Record<string, any>): Promise<{ runId: string | null; skipped: boolean; reason?: TriggerSkipReason; message: string }> {
    if (!this.ctx) return { runId: null, skipped: false, message: '触发器未接线' };

    const previous = row.last_run_id ?? null;
    if (previous && this.ctx.isRunActive?.(previous)) {
      return this.skip(row, { runId: previous, message: `上一轮（${previous}）还在运行，本次跳过`, reason: 'TRIGGER_OVERLAP_SKIPPED' });
    }

    try {
      const action = JSON.parse(row.action_json) as TriggerAction;
      if (action.sessionId && this.ctx.isSessionActive?.(action.sessionId)) {
        return this.skip(row, { message: `会话 ${action.sessionId} 里已有任务在运行，本次跳过`, reason: 'TRIGGER_OVERLAP_SKIPPED' });
      }
      // webhook body 变量：goal 里的 {{key}} 替换（浅层字符串替换即可）
      let goal = action.goal;
      for (const [k, v] of Object.entries(vars.body ?? {})) {
        goal = goal.split(`{{${k}}}`).join(typeof v === 'string' ? v : JSON.stringify(v));
      }
      if (row.kind === 'webhook' && this.isEcho(row, goal)) {
        return this.skip(row, { message: '回声：窗口内已为完全相同的内容开过一轮（多半是自己触发的动作绕了回来），本次跳过', reason: 'TRIGGER_ECHO_SUPPRESSED' });
      }
      if (action.freshSession) action.sessionId = 'sess_' + nanoid();
      const { runId } = await this.ctx.startRun({ ...action, goal }, vars);
      if (row.kind === 'webhook') this.lastWebhookGoal.set(row.id, { hash: goalFingerprint(goal), at: this.now() });
      const next = this.computeNext(row.kind, row.spec);
      stmt(`UPDATE schedules SET last_run_id = ?, last_fired_at = ?, next_fire_at = ?, fire_count = fire_count + 1, last_error = NULL, updated_at = ? WHERE id = ?`)
        .run(runId, nowIso(), next ? next.toISOString() : null, nowIso(), row.id);
      this.recordExecution(row.id, { runId, status: 'started' });
      if (row.max_duration_min) this.armDeadline(row.id, runId, row.max_duration_min);
      return { runId, skipped: false, message: '已触发' };
    } catch (err: any) {
      // 终审 P2：失败也推进 next_fire_at（永久性错误不再每 60s 热循环重试）
      const detail = String(err?.message ?? err).slice(0, 500);
      const nextAfterFail = this.computeNext(row.kind, row.spec);
      stmt(`UPDATE schedules SET last_error = ?, next_fire_at = ?, updated_at = ? WHERE id = ?`)
        .run(detail, nextAfterFail ? nextAfterFail.toISOString() : null, nowIso(), row.id);
      this.recordExecution(row.id, { status: 'failed', detail });
      return { runId: null, skipped: false, message: detail };
    }
  }

  /**
   * 跳过这一次：记一条"因…跳过"，推进下次时间（不然每一拍都会再来试），
   * 不计入触发次数，不动 last_run_id。
   */
  private skip(row: ScheduleRow, e: { runId?: string | null; message: string; reason?: TriggerSkipReason }): { runId: null; skipped: true; reason?: TriggerSkipReason; message: string } {
    this.recordExecution(row.id, { runId: e.runId ?? null, status: 'skipped', detail: e.message });
    const next = this.computeNext(row.kind, row.spec);
    stmt(`UPDATE schedules SET next_fire_at = ?, updated_at = ? WHERE id = ?`)
      .run(next ? next.toISOString() : null, nowIso(), row.id);
    return { runId: null, skipped: true, message: e.message, ...(e.reason ? { reason: e.reason } : {}) };
  }

  /** 记一条执行记录，并把这个触发器的记录裁到保留条数 */
  private recordExecution(scheduleId: string, e: { runId?: string | null; status: TriggerExecutionStatus; detail?: string | null }): void {
    stmt(`INSERT INTO trigger_executions (id, schedule_id, fired_at, run_id, status, detail) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(`tex_${nanoid(12)}`, scheduleId, nowIso(), e.runId ?? null, e.status, e.detail ?? null);
    stmt(`DELETE FROM trigger_executions WHERE schedule_id = ? AND id NOT IN (
            SELECT id FROM trigger_executions WHERE schedule_id = ? ORDER BY fired_at DESC, rowid DESC LIMIT ${EXECUTIONS_KEPT})`)
      .run(scheduleId, scheduleId);
  }

  /** 单轮时限：到点还在跑 → 取消并标明原因；到点前已结束 → 什么都不做 */
  private armDeadline(scheduleId: string, runId: string, minutes: number): void {
    const limitMs = minutes * 60_000;
    const timer = setTimeout(() => {
      this.deadlines.delete(timer);
      const ctx = this.ctx;
      if (!ctx?.cancelRun) return;
      // 没接"还在跑"的判断时无从得知 run 的状态：交给 cancelRun 自己判断（它对已结束的 run 返回 false）
      if (ctx.isRunActive && !ctx.isRunActive(runId)) return;
      if (!ctx.cancelRun(runId, TRIGGER_TIME_LIMIT_REASON)) return;
      stmt(`UPDATE trigger_executions SET status = 'timed_out', detail = ?, duration_ms = ? WHERE schedule_id = ? AND run_id = ? AND status = 'started'`)
        .run(`超过单轮时限（${minutes} 分钟），已取消`, limitMs, scheduleId, runId);
    }, limitMs);
    timer.unref?.();
    this.deadlines.add(timer);
  }

  private computeNext(kind: TriggerKind, spec: string): Date | null {
    if (kind === 'interval') {
      const sec = parseInt(spec, 10);
      return Number.isInteger(sec) ? new Date(Date.now() + sec * 1000) : null;
    }
    if (kind === 'cron') return nextCronTime(spec);
    return null; // webhook 由入站驱动
  }
}
