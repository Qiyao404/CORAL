import type { DB } from './db.js';
import { getDb } from './db.js';
import { nanoid } from 'nanoid';

/**
 * M1-5：runs 表仓储（v2 Free 模式运行记录）。
 * 002 迁移后含 session_id（D17 多会话）/ final_content / end_reason。
 */

export type RunStatus = 'created' | 'running' | 'waiting_human' | 'completed' | 'failed' | 'cancelled';
export type RunMode = 'free' | 'graph';
export const AUTOMATION_PREFIXES = ['gaia-eval', 'pawbench', 'eval-', 'benchmark-'];

export interface RunRequest {
  key: string;
  hash: string;
}

export interface RunRow {
  id: string;
  goal: string;
  mode: RunMode;
  status: RunStatus;
  session_id: string | null;
  workspace_id: string | null;
  parent_run_id: string | null;
  fork_from_seq: number | null;
  graph_json: string | null;
  model_profile_id: string | null;
  budget_json: string | null;
  cost_usd: number;
  /** 这个任务的 cost_usd 是不是按单价算出来的（迁移 009）：0 = 没填单价，cost_usd 的 0 不代表"没花钱" */
  cost_priced: number;
  tokens_in: number;
  tokens_out: number;
  error_json: string | null;
  final_content: string | null;
  end_reason: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
}

export type Run = Omit<RunRow, 'budget_json' | 'error_json' | 'graph_json'> & {
  budget?: Record<string, any> | null;
  error?: Record<string, any> | null;
  graph?: Record<string, any> | null;
};

const SUMMARY_FIELDS = ['id', 'session_id', 'workspace_id', 'goal', 'mode', 'status',
  'parent_run_id', 'fork_from_seq', 'end_reason', 'created_at'] as const;
type RunSummary = Pick<RunRow, typeof SUMMARY_FIELDS[number]>;
type RunFilter = { sessionId?: string; hasSession?: boolean; status?: string; mode?: string; limit?: number; offset?: number };

function nowIso(): string {
  return new Date().toISOString();
}

export class RunStore {
  private dbProvider: () => DB;
  private cachedDb: DB | null = null;
  private stmts = new Map<string, import('better-sqlite3').Statement>();

  constructor(dbProvider: () => DB = getDb) {
    this.dbProvider = dbProvider;
  }

  private db(): DB {
    const db = this.dbProvider();
    if (db !== this.cachedDb) {
      this.stmts.clear();
      this.cachedDb = db;
    }
    return db;
  }

  private stmt(sql: string): import('better-sqlite3').Statement {
    let s = this.stmts.get(sql);
    if (!s) {
      s = this.db().prepare(sql);
      this.stmts.set(sql, s);
    }
    return s;
  }

  findRequest(key: string) {
    return this.stmt(`SELECT rr.body_hash AS hash, r.id AS runId, r.session_id AS sessionId, r.mode, r.status
      FROM run_requests rr JOIN runs r ON r.id = rr.run_id WHERE rr.request_key = ?`).get(key) as
      { hash: string; runId: string; sessionId: string | null; mode: RunMode; status: RunStatus } | undefined;
  }

  insert(input: {
    id: string;
    goal: string;
    mode: RunMode;
    sessionId?: string;
    budget?: Record<string, any>;
    modelProfileId?: string;
    /** M2：graph 模式的 DSL 定义（graph_json 列） */
    graph?: Record<string, any>;
    /** M2 实测：graph run 绑定的工作区（产物落点，resume 时重新解析） */
    workspaceId?: string;
    /** M4-1：fork 来源 run（parent_run_id 列） */
    parentRunId?: string;
    /** M4-1：fork 自哪个 checkpoint（fork_from_seq 列） */
    forkFromSeq?: number;
  }, request?: RunRequest): void {
    // 多进程也由库中的唯一键兜底。只有任务和编号一起提交，调用者才可以发事件、开始执行。
    if (request) {
      this.db().transaction(() => {
        this.insert(input);
        this.stmt('INSERT INTO run_requests (request_key, body_hash, run_id) VALUES (?, ?, ?)')
          .run(request.key, request.hash, input.id);
      })();
      return;
    }
    const ts = nowIso();
    this.stmt(
      `INSERT INTO runs (id, goal, mode, status, session_id, budget_json, model_profile_id, graph_json, workspace_id, parent_run_id, fork_from_seq, cost_usd, tokens_in, tokens_out, created_at, updated_at)
       VALUES (?, ?, ?, 'created', ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, ?, ?)`
    ).run(
      input.id,
      input.goal,
      input.mode,
      input.sessionId ?? null,
      input.budget ? JSON.stringify(input.budget) : null,
      input.modelProfileId ?? null,
      input.graph ? JSON.stringify(input.graph) : null,
      input.workspaceId ?? null,
      input.parentRunId ?? null,
      input.forkFromSeq ?? null,
      ts,
      ts
    );
  }

  get(id: string): Run | null {
    const row = this.stmt(`SELECT * FROM runs WHERE id = ?`).get(id) as RunRow | undefined;
    return row ? this.fromRow(row) : null;
  }

  update(id: string, partial: {
    status?: RunStatus;
    finalContent?: string;
    endReason?: string | null;
    tokensIn?: number;
    tokensOut?: number;
    costUsd?: number;
    /** 与 costUsd 一起给：true = 按单价算出来的；false = 没填单价 */
    costPriced?: boolean;
    error?: Record<string, any>;
  }): Run | null {
    const existing = this.get(id);
    if (!existing) return null;
    const ts = nowIso();
    this.stmt(
      `UPDATE runs SET status = ?, final_content = ?, end_reason = ?, tokens_in = ?, tokens_out = ?,
       cost_usd = ?, cost_priced = ?, error_json = ?, updated_at = ?, completed_at = CASE WHEN ? IN ('completed','failed','cancelled') THEN COALESCE(completed_at, ?) ELSE completed_at END
       WHERE id = ?`
    ).run(
      partial.status ?? existing.status,
      partial.finalContent ?? existing.final_content ?? null,
      partial.endReason !== undefined ? partial.endReason : (existing.end_reason ?? null),
      partial.tokensIn ?? existing.tokens_in,
      partial.tokensOut ?? existing.tokens_out,
      partial.costUsd ?? existing.cost_usd,
      partial.costPriced === undefined ? existing.cost_priced : (partial.costPriced ? 1 : 0),
      partial.error !== undefined ? (partial.error ? JSON.stringify(partial.error) : null) : (existing.error ? JSON.stringify(existing.error) : null),
      ts,
      partial.status ?? existing.status,
      ts,
      id
    );
    return this.get(id);
  }

  list(filter?: RunFilter & { summary?: false }): { total: number; items: Run[] };
  list(filter: RunFilter & { summary: boolean }): { total: number; items: RunSummary[] };
  list(filter: RunFilter & { summary?: boolean } = {}): { total: number; items: RunSummary[] } {
    const where: string[] = [];
    const params: any[] = [];
    if (filter.hasSession) where.push("session_id <> ''");
    if (filter.sessionId) {
      where.push('session_id = ?');
      params.push(filter.sessionId);
    }
    if (filter.mode) {
      where.push('mode = ?');
      params.push(filter.mode);
    }
    if (filter.status) {
      where.push('status = ?');
      params.push(filter.status);
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = (this.stmt(`SELECT COUNT(*) AS n FROM runs ${whereSql}`).get(...params) as any).n;
    const limit = Math.min(filter.limit ?? 50, 200);
    const offset = filter.offset ?? 0;
    const fields = filter.summary ? SUMMARY_FIELDS.join(', ') : '*';
    const rows = this.stmt(
      `SELECT ${fields} FROM runs ${whereSql} ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?`
    ).all(...params, limit, offset);
    return { total, items: filter.summary ? rows as RunSummary[] : (rows as RunRow[]).map(r => this.fromRow(r)) };
  }

  /** 对话索引跨页时，按当前页涉及的会话补全首问与轮数。 */
  sessionSummaries(ids: string[]): Record<string, { title: string; count: number }> {
    const rows = this.stmt(`SELECT r.session_id AS id, COUNT(*) AS n,
      (SELECT goal FROM runs first WHERE first.session_id = r.session_id AND first.mode = 'free'
        ORDER BY first.created_at, first.rowid LIMIT 1) AS title
      FROM runs r WHERE r.mode = 'free' AND r.session_id IN (SELECT value FROM json_each(?))
      GROUP BY r.session_id`).all(JSON.stringify(ids)) as Array<{ id: string; title: string; n: number }>;
    return Object.fromEntries(rows.map(r => [r.id, { title: r.title, count: r.n }]));
  }

  /** 删除 run（events/checkpoints 由外键级联清除）；不存在返回 false */
  delete(id: string): boolean {
    const info = this.stmt('DELETE FROM runs WHERE id = ?').run(id);
    return info.changes > 0;
  }

  /** 删除整个会话（D17）— 按 session_id 批量删除，返回删除数量 */
  deleteSession(sessionId: string): number {
    const info = this.stmt('DELETE FROM runs WHERE session_id = ?').run(sessionId);
    return info.changes;
  }

  private fromRow(r: RunRow): Run {
    const { budget_json, error_json, graph_json, ...rest } = r;
    return {
      ...rest,
      budget: budget_json ? safeParse(budget_json) : null,
      error: error_json ? safeParse(error_json) : null,
      graph: graph_json ? safeParse(graph_json) : null,
    };
  }
}

function safeParse(s: string): any {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}

export function newRunId(): string {
  return `r_${nanoid(12)}`;
}
