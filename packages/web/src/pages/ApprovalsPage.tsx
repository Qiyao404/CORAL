import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { CheckCircle2, XCircle, Loader2, RefreshCw } from 'lucide-react';
import { api } from '../api/client';
import { taskPath } from '../hooks/session-select';
import { Tag } from '../components/ui';
import { DiffWithComments } from '../components/DiffWithComments';
import { mergeReason, reasonRoom, type LineComment } from '../components/diff-comments';
import { useI18n } from '../i18n';

/**
 * M2-4：审批中心 — 跨 run 汇聚全部待审批（Free 模式工具审批 + Graph 模式节点审批）。
 * 审批决定直接落到对应 run；graph 节点审批支持改参数（JSON 编辑）。
 */
interface PendingItem {
  runId: string;
  approvalId: string;
  kind: 'tool' | 'node';
  tool?: string;
  node?: string;
  skill?: string;
  goal?: string;
  sessionId?: string;
  workspace?: string;
  input?: Record<string, any>;
  /** 写文件类审批带的改动（统一 diff 文本）；没有就不显示 */
  file?: string;
  diff?: string | null;
}

function originalTask(item: PendingItem) {
  return taskPath({ taskId: item.runId, sessionId: item.sessionId, mode: item.kind === 'node' ? 'graph' : 'free' });
}

export default function ApprovalsPage() {
  const { t } = useI18n();
  const [params] = useSearchParams();
  const target = params.get('approval');
  const [decision, setDecision] = useState<{ item: PendingItem; approved: boolean }>();
  const [items, setItems] = useState<PendingItem[]>([]);
  const [loading, setLoading] = useState(true);
  const fetching = useRef(false);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState<string[]>([]);
  const [issues, setIssues] = useState<Record<string, string>>({});
  const sequence = useRef(0);
  const [edits, setEdits] = useState<Record<string, string>>({});
  // 拒绝时留的说明（按审批各记一份）
  const [reasons, setReasons] = useState<Record<string, string>>({});
  // 逐行意见（按审批各记一份，2026-12-25）：拒绝时和说明合成一条带行号的反馈
  const [lineComments, setLineComments] = useState<Record<string, LineComment[]>>({});

  const refresh = useCallback(async () => {
    const request = ++sequence.current;
    fetching.current = true;
    setLoading(true);
    try {
      const d = await api.listPendingApprovals(true);
      if (request !== sequence.current) return;
      setItems(d.items ?? []);
      setReady(true);
      setError(false);
    } catch { if (request === sequence.current) setError(true); }
    finally {
      if (request === sequence.current) {
        fetching.current = false;
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    refresh();
    const t = setInterval(() => { if (!fetching.current) void refresh(); }, 4000);
    return () => { sequence.current++; clearInterval(t); };
  }, [refresh]);

  const focused = items.find(item => item.approvalId === target);
  const ordered = focused ? [focused, ...items.filter(item => item !== focused)] : items;

  const decide = async (item: PendingItem, approved: boolean, reason?: string) => {
    const { runId, approvalId } = item;
    if (busy.includes(approvalId) || error) return;
    const issue = (message: string) => setIssues(prev => ({ ...prev, [approvalId]: message }));
    let input: any;
    const draft = edits[approvalId];
    if (approved && draft && draft.trim()) {
      try { input = JSON.parse(draft); } catch { issue(t('approvals.invalidJson')); return; }
      if (!input || typeof input !== 'object' || Array.isArray(input)) { issue(t('approvals.invalidJson')); return; }
    }
    issue('');
    setBusy(prev => [...prev, approvalId]);
    try {
      await api.resolveApproval(runId, approvalId, approved, input, reason);
      setDecision({ item, approved });
      setItems(prev => prev.filter(row => row.approvalId !== approvalId));
      await refresh();
    } catch (err: any) {
      issue(t('approvals.failed', { msg: err.message }));
    } finally { setBusy(prev => prev.filter(id => id !== approvalId)); }
  };

  return (
    <div className="work-page">
      <header className="work-heading">
        <h1>{t('approvals.title')}</h1>
        <button onClick={refresh} disabled={loading} aria-label={t('approvals.refresh')} title={t('approvals.refresh')} className="chat-icon">
          {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : <RefreshCw className="w-4 h-4" />}
        </button>
      </header>
      {error && <div role="alert" className="work-error">
        {t('approvals.loadFailed')}<button disabled={loading} onClick={refresh}>{t('tasks.retry')}</button>
      </div>}
      {decision && <div role="status" className="flex items-center gap-3 mb-4 text-sm">
        <CheckCircle2 className="w-4 h-4 text-status-success shrink-0" />
        <span className="truncate">{t(decision.approved ? 'approvals.accepted' : 'approvals.rejected')} · {decision.item.goal ?? decision.item.tool ?? decision.item.node}</span>
        <Link className="text-brand hover:underline shrink-0" to={originalTask(decision.item)}>{t('approvals.goTo')}</Link>
      </div>}
      {target && !focused && ready && !error && decision?.item.approvalId !== target &&
        <p className="text-sm text-fg-muted mb-5" role="status">{t('approvals.noLongerPending')}</p>}
      {!error && items.length === 0 && (
        <div role="status" className="flex items-center justify-center gap-3 py-20 text-sm text-fg-secondary">
          {!ready ? t('approvals.loading') : <><CheckCircle2 className="w-5 h-5 text-status-success" />{t('approvals.empty')}</>}
        </div>
      )}
      {items.length > 0 && <p className="text-sm text-fg-muted mb-5">{t('approvals.help')}</p>}

      {ordered.map(item => (
        <div key={item.approvalId} className="bg-bg-panel mb-5 rounded-xl p-5 space-y-3">
          {item.goal && <h2 className="[overflow-wrap:anywhere]">{item.goal}</h2>}
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <Tag variant={item.kind === 'node' ? 'brand' : 'info'}>{item.kind === 'node' ? t('approvals.graphNode') : t('approvals.tool')}</Tag>
            <span className="text-fg-primary font-medium">{item.node ?? item.tool}</span>
            {item.file && <span className="text-sm font-medium break-all">{item.file}</span>}
            {item.skill && <span className="text-fg-muted">{item.skill}</span>}
            <span className="flex-1" />
            {item.workspace && <span className="text-fg-muted">{t('approvals.workspace')} · {item.workspace}</span>}
            <Link className="text-brand hover:underline" title={item.runId} to={originalTask(item)}>{t('approvals.goTo')}</Link>
          </div>
          {item.kind === 'tool' && item.input && (
            <details open={!item.diff}>
              <summary className="text-xs text-fg-secondary cursor-pointer">{t('approvals.review')}</summary>
              <pre className="mt-2 text-xs bg-bg-raise rounded-lg p-3 max-h-48 overflow-auto whitespace-pre-wrap break-words">{JSON.stringify(item.input, null, 2)}</pre>
            </details>
          )}
          {item.kind === 'tool' && item.diff && (
            <DiffWithComments
              diff={item.diff}
              comments={lineComments[item.approvalId] ?? []}
              onChange={next => setLineComments(prev => ({ ...prev, [item.approvalId]: next }))}
              maxHeight="max-h-56"
            />
          )}
          {item.kind === 'node' && (
            <>
              <pre className="text-xs text-fg-muted glass border border-glass-border rounded-lg p-2 max-h-24 overflow-y-auto whitespace-pre-wrap break-words">{t('approvals.currentParams')}{JSON.stringify(item.input ?? {}, null, 2)}</pre>
              <textarea
                aria-label={t('approvals.editParamsPlaceholder')}
                value={edits[item.approvalId] ?? ''}
                onChange={e => setEdits(prev => ({ ...prev, [item.approvalId]: e.target.value }))}
                placeholder={t('approvals.editParamsPlaceholder')}
                spellCheck={false}
                className="w-full h-20 glass border border-glass-border rounded-lg p-2 font-mono text-xs text-fg-primary outline-none focus:border-brand/40 resize-none"
              />
            </>
          )}
          <input
            aria-label={t('approvals.rejectReasonPlaceholder')}
            value={reasons[item.approvalId] ?? ''}
            maxLength={reasonRoom(lineComments[item.approvalId] ?? [])}
            onChange={e => setReasons(prev => ({ ...prev, [item.approvalId]: e.target.value }))}
            placeholder={t('approvals.rejectReasonPlaceholder')}
            className="w-full glass border border-glass-border rounded-lg px-2 py-1.5 text-xs text-fg-primary outline-none focus:border-brand/40"
          />
          {issues[item.approvalId] && <p className="text-sm text-status-danger" role="alert">{issues[item.approvalId]}</p>}
          <div className="flex items-center gap-2">
            <button disabled={error || busy.includes(item.approvalId)} onClick={() => decide(item, true)}
              className="px-3 py-1.5 rounded-lg bg-brand text-bg-base text-sm cursor-pointer hover:bg-brand-hover disabled:opacity-50 flex items-center gap-1">
              <CheckCircle2 className="w-3.5 h-3.5" /> {t('approvals.approve')}{item.kind === 'node' ? t('approvals.andContinue') : ''}
            </button>
            <button disabled={error || busy.includes(item.approvalId)} onClick={() => decide(item, false, mergeReason(reasons[item.approvalId] ?? '', lineComments[item.approvalId] ?? []) || undefined)}
              className="px-3 py-1.5 rounded-lg text-status-danger text-sm cursor-pointer hover:bg-status-danger/10 disabled:opacity-50 flex items-center gap-1">
              <XCircle className="w-3.5 h-3.5" /> {t('approvals.deny')}
            </button>
            {busy.includes(item.approvalId) && <span role="status" className="text-xs text-fg-muted">{t('approvals.sending')}</span>}
          </div>
        </div>
      ))}
    </div>
  );
}
