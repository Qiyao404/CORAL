import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Inbox, ArrowRight } from 'lucide-react';
import { api } from '../api/client';
import { useI18n } from '../i18n';

/**
 * 控制台上的"等你拍板"（2026-12-25）：把散在四个地方、需要人出面的事列在一处——
 * 等你审批的调用（审批页）、等你回答的问题（那条对话里）、等你裁决的提议（技能页 / 设置页）、
 * 最近失败的触发器（连接器页）。以前只有进了对应页面才知道有事等着。
 * 每块各自取数：一块没取到不拖累其余几块，如实说哪一块没取到。10 秒刷新一次，和页面的其它数据同步。
 * 一件事都没有时整块不显示。
 */

const SHOW_PER_SECTION = 5;
const SOURCES = ['approvals', 'questions', 'proposals', 'failures'] as const;
type Source = typeof SOURCES[number];
type Row = Record<string, any>;
interface Pending {
  approvals: Row[];
  questions: Row[];
  proposals: Row[];
  failures: Row[];
  /** 哪几块没取到 */
  failed: Source[];
}

/** 把"调接口"包成一定会落定的Promise：方法不存在、调用时同步抛错，都算"这一块没取到"，不会抛成未处理的异常 */
const settle = <T,>(call: () => Promise<T>): Promise<T> => Promise.resolve().then(call);

export async function fetchPending(): Promise<Pending> {
  const results = await Promise.allSettled([
    settle(() => api.listPendingApprovals()),
    settle(() => api.listPendingQuestions()),
    settle(() => api.getEvolutionProposals('pending')),
    settle(() => api.listAllTriggerExecutions({ status: 'failed', limit: SHOW_PER_SECTION })),
  ]);
  const pick = (i: number): Row[] => {
    const r = results[i];
    return r.status === 'fulfilled' ? ((r.value as any)?.items ?? []) : [];
  };
  return {
    approvals: pick(0),
    questions: pick(1),
    proposals: pick(2),
    failures: pick(3),
    failed: SOURCES.filter((_, i) => results[i].status === 'rejected'),
  };
}

/** 一条待裁决提议去哪里处理：技能类在技能页，画像 / 记忆类在设置页 */
export function proposalTarget(kind: string): string {
  return kind === 'skill_revision' || kind === 'skill_new' ? '/skills' : '/settings';
}

/** 一个待回答的问题去哪里回答：那条对话里（有会话就带上会话） */
export function questionTarget(q: { runId: string; sessionId: string | null }): string {
  const qs = new URLSearchParams();
  if (q.sessionId) qs.set('session', q.sessionId);
  qs.set('run', q.runId);
  return `/chat?${qs.toString()}`;
}

export function PendingDecisions() {
  const { t } = useI18n();
  const [data, setData] = useState<Pending | null>(null);
  const sequence = useRef(0);

  useEffect(() => {
    const load = () => {
      const request = ++sequence.current;
      fetchPending()
        .then(next => { if (request === sequence.current) setData(next); })
        // 最后一道兜底：这一拍出了意料之外的错就留到下一拍（10 秒后）再试，不抛成未处理的异常
        .catch(() => { /* 下一拍再试 */ });
    };
    load();
    const timer = setInterval(load, 10_000);
    return () => { sequence.current++; clearInterval(timer); };
  }, []);

  if (!data) return null;
  const sections: Array<{ source: Source; rows: Row[]; to: string | ((row: Row) => string); text: (row: Row) => string }> = [
    { source: 'approvals', rows: data.approvals,
      to: p => p.approvalId && p.goal ? '/approvals?' + new URLSearchParams({ approval: p.approvalId }) : '/approvals',
      text: p => [p.file || (p.kind === 'node' ? t('dashboard.pending.node') : p.tool ?? p.kind), p.goal].filter(Boolean).join(' · ') },
    { source: 'questions', rows: data.questions, to: row => questionTarget({ runId: row.runId, sessionId: row.sessionId ?? null }), text: q => `${q.question}（${q.goal ?? ''}）` },
    { source: 'proposals', rows: data.proposals, to: row => proposalTarget(row.kind), text: p => `${t(p.kind === 'skill_revision' ? 'evo.kindRevision' : p.kind === 'skill_new' ? 'evo.kindNew' : p.kind === 'memory_rewrite' ? 'evo.kindMemory' : 'evo.kindProfile')}${p.skillName ? ` · ${p.skillName}` : ''}` },
    { source: 'failures', rows: data.failures, to: '/connectors?tab=triggers', text: e => `${e.triggerName ?? e.scheduleId}${e.detail ? `：${String(e.detail).slice(0, 120)}` : ''}` },
  ];
  const total = sections.reduce((n, s) => n + s.rows.length, 0);
  if (total === 0 && data.failed.length === 0) return null;

  return (
    <section className="pending-panel" data-testid="pending-decisions">
      <h2 className="flex items-center gap-2">
        <Inbox className="w-4 h-4 text-brand" /> {t('dashboard.pending.title')}
        {total > 0 && <span className="text-fg-muted text-sm font-normal">{total}</span>}
      </h2>
      <div className="pending-list">
        {sections.filter(s => s.rows.length > 0).map(s => (
          <div key={s.source} data-testid={`pending-${s.source}`}>
            <p className="text-xs text-fg-muted pt-2.5">{t(`dashboard.pending.${s.source}`)}</p>
            <ul className="min-w-0">
              {s.rows.slice(0, SHOW_PER_SECTION).map((row, i) => {
                const to = typeof s.to === 'function' ? s.to(row) : s.to;
                return (
                  <li key={row.approvalId ?? row.questionId ?? row.id ?? i}>
                    <Link to={to} className="flex items-center gap-3 py-2 text-sm hover:text-brand">
                      <span className="flex-1 truncate" title={s.text(row)}>{s.text(row)}</span>
                      <ArrowRight className="w-3.5 h-3.5 text-fg-muted" />
                    </Link>
                  </li>
                );
              })}
            </ul>
            {s.rows.length > SHOW_PER_SECTION && <p className="text-[11px] text-fg-disabled mt-1">{t('dashboard.pending.more', { n: s.rows.length - SHOW_PER_SECTION })}</p>}
          </div>
        ))}
      </div>
      {data.failed.length > 0 && (
        <p className="text-[11px] text-status-warn mt-3" data-testid="pending-partial">
          {t('dashboard.pending.partial', { which: data.failed.map(f => t(`dashboard.pending.${f}`)).join('、') })}
        </p>
      )}
    </section>
  );
}
