import { nanoid } from 'nanoid';
import type { DB } from './db.js';
import { getDb } from './db.js';

/**
 * M1-5：run 事件仓储（events 表，§4.4 事件溯源）。
 * 每 run 内 seq 严格递增，由这里的 nextSeq 统一分配（E3）；数据库另有 UNIQUE (run_id, seq) 兜底。支持 afterSeq 增量分页（M1-9）。
 */

/**
 * 事件序号的缓存（E3）：按数据库连接共享，而不是按 store 实例——
 * RunEngine 与 GraphRunService 各拿一个 RunEventStore，写的是同一张表；同一个任务两边都可能写事件，
 * 发号器只能有一份（过去两处各维护一张计数表、互不知情，交替写就撞号）。
 * 按连接挂缓存：换了连接（重开库）缓存自然作废；连接不变时，缓存里的数只会不小于库里已有的最大序号。
 */
const seqCounters = new WeakMap<DB, Map<string, number>>();

export interface RunEventRow {
  id: string;
  run_id: string;
  seq: number;
  type: string;
  agent_id: string | null;
  tool_name: string | null;
  payload_json: string;
  created_at: string;
}

export interface RunEvent {
  eventId: string;
  runId: string;
  seq: number;
  type: string;
  agentId?: string | null;
  toolName?: string | null;
  payload: Record<string, any>;
  timestamp: string;
}

export class RunEventStore {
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

  insert(input: {
    runId: string;
    seq: number;
    type: string;
    agentId?: string;
    toolName?: string;
    payload?: Record<string, any>;
    timestamp?: string;
  }): RunEvent {
    const event: RunEvent = {
      eventId: nanoid(),
      runId: input.runId,
      seq: input.seq,
      type: input.type,
      agentId: input.agentId ?? null,
      toolName: input.toolName ?? null,
      payload: input.payload ?? {},
      timestamp: input.timestamp ?? new Date().toISOString(),
    };
    this.stmt(
      `INSERT INTO events (id, run_id, seq, type, agent_id, tool_name, payload_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      event.eventId,
      event.runId,
      event.seq,
      event.type,
      event.agentId,
      event.toolName,
      JSON.stringify(event.payload),
      event.timestamp
    );
    return event;
  }

  /** 按 seq 升序；afterSeq 增量拉取（断线续传游标） */
  listByRun(runId: string, afterSeq = 0, limit = 500): RunEvent[] {
    const rows = this.stmt(
      `SELECT * FROM events WHERE run_id = ? AND seq > ? ORDER BY seq LIMIT ?`
    ).all(runId, afterSeq, Math.min(limit, 2000)) as RunEventRow[];
    return rows.map(r => this.fromRow(r));
  }

  listArtifacts(runId: string): RunEvent[] {
    const rows = this.stmt(
      "SELECT * FROM events WHERE run_id = ? AND type = 'artifact' ORDER BY seq"
    ).all(runId) as RunEventRow[];
    return rows.map(r => this.fromRow(r));
  }

  /** 直接按会话读附件与交付记录，避免分页截断和每轮两次查询。 */
  listSessionFiles(sessionId: string): RunEvent[] {
    const rows = this.stmt(`SELECT e.* FROM runs r JOIN events e ON e.run_id = r.id
      WHERE r.session_id = ? AND e.type IN ('artifact', 'run.created')
      ORDER BY e.run_id, e.seq`).all(sessionId) as RunEventRow[];
    return rows.map(r => this.fromRow(r));
  }

  /** 暂停交接只读主代理对外的文字，独立于 UI 的事件窗口。 */
  progress(runId: string): string[] {
    const rows = this.stmt(
      "SELECT type, payload_json FROM events WHERE run_id = ? AND agent_id = 'main' AND type IN ('loop.delta','loop.progress_report') ORDER BY seq"
    ).all(runId) as Pick<RunEventRow, 'type' | 'payload_json'>[];
    const steps = new Map<number, string>();
    for (const row of rows) {
      const { step, delta, text } = JSON.parse(row.payload_json);
      steps.set(step, row.type === 'loop.progress_report' ? text : (steps.get(step) ?? '') + (delta ?? ''));
    }
    return [...steps.values()].map(s => s.split(/<｜|<</, 1)[0].trim()).filter(Boolean);
  }

  countByRun(runId: string): number {
    const row = this.stmt(`SELECT COUNT(*) AS n FROM events WHERE run_id = ?`).get(runId) as any;
    return row.n;
  }

  /** run 内当前最大 seq（断点恢复/校准用） */
  maxSeq(runId: string): number {
    const row = this.stmt(`SELECT MAX(seq) AS m FROM events WHERE run_id = ?`).get(runId) as any;
    return row.m ?? 0;
  }

  /**
   * 该任务的下一个事件序号：本连接首次触达该任务时从库里已有的最大序号续接（重启后接着写不从 1 再数），之后在内存里累加。
   * 写事件的出口一律从这里取号，不要自己加一。
   */
  nextSeq(runId: string): number {
    const db = this.db();
    let counters = seqCounters.get(db);
    if (!counters) seqCounters.set(db, counters = new Map());
    const next = (counters.get(runId) ?? this.maxSeq(runId)) + 1;
    counters.set(runId, next);
    return next;
  }

  /** 任务已结束：释放它的序号缓存（之后若还有收尾事件要写，会重新从库里续接） */
  releaseSeq(runId: string): void {
    seqCounters.get(this.db())?.delete(runId);
  }

  private fromRow(r: RunEventRow): RunEvent {
    return {
      eventId: r.id,
      runId: r.run_id,
      seq: r.seq,
      type: r.type,
      agentId: r.agent_id,
      toolName: r.tool_name,
      payload: safeParse(r.payload_json),
      timestamp: r.created_at,
    };
  }
}

function safeParse(s: string): Record<string, any> {
  try {
    return JSON.parse(s) ?? {};
  } catch {
    return {};
  }
}
