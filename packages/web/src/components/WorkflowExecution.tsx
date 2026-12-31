import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowLeft, ChevronRight, Download, FileText, ShieldAlert, Square } from 'lucide-react';
import { api } from '../api/client';
import { useRunStream, type RunEventItem } from '../hooks/useRunStream';
import { useI18n } from '../i18n';
import { AgentDag, type AgentNodeData } from './dag/AgentDag';
import { statusLabels } from './TaskRow';
import { Fold, StatusIcon } from './ui';

interface GraphNode {
  id: string;
  skill: string;
  status: AgentNodeData['status'];
  outputs?: unknown;
  error?: string;
}
interface Approval { approvalId: string; node: string; input: Record<string, unknown> }
const terminal = ['completed', 'failed', 'cancelled', 'interrupted'];

function graphView(nodes: GraphNode[], events: RunEventItem[]) {
  const byId = new Map(nodes.map(n => [n.id, n]));
  const pending = new Map<string, Approval>();
  const files = new Map<string, { name: string; node: string }>();
  let status = '';
  let error = '';
  for (const event of events) {
    const p = event.payload;
    const node = byId.get(p.node);
    switch (event.type) {
      case 'graph.node_running':
      case 'graph.node_completed':
      case 'graph.node_failed':
      case 'graph.node_skipped':
        if (node) {
          node.status = event.type.slice('graph.node_'.length) as GraphNode['status'];
          if (p.error) node.error = String(p.error);
          if (node.status === 'completed') node.outputs = p.outputs;
        }
        break;
      case 'artifact':
        if (node && p.rel && p.name) files.set(p.rel, { name: p.name, node: node.id });
        break;
      case 'node.approval_required':
        if (node) {
          node.status = 'waiting_human';
          pending.set(p.approvalId, { approvalId: p.approvalId, node: node.id, input: p.input ?? {} });
        }
        break;
      case 'node.approval_resolved':
        pending.delete(p.approvalId);
        if (node) node.status = p.approved ? 'running' : 'failed';
        break;
      case 'run.completed':
      case 'run.failed':
      case 'run.cancelled':
        status = event.type.slice(4);
        if (p.error) error = String(p.error);
        break;
    }
  }
  return { nodes, status, error, files, approvals: [...pending.values()] };
}

function ApprovalForm({ runId, approval, count }: { runId: string; approval: Approval; count: number }) {
  const { t } = useI18n();
  const original = JSON.stringify(approval.input, null, 2);
  const [draft, setDraft] = useState(original);
  const [reason, setReason] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const decide = async (approve: boolean) => {
    let input;
    if (approve && draft !== original) {
      try { input = JSON.parse(draft); } catch { return setError(t('workflow.errParamJson')); }
      if (!input || typeof input !== 'object' || Array.isArray(input)) return setError(t('workflow.errParamJson'));
    }
    setError('');
    setBusy(true);
    try {
      await api.resolveApproval(runId, approval.approvalId, approve, input, !approve && reason.trim() || undefined);
    } catch (err: any) {
      setError(err.message);
      setBusy(false);
    }
  };

  return (
    <section className="flow-review space-y-3">
      <h2 className="flex items-center gap-2 break-all"><ShieldAlert className="w-4 h-4 shrink-0 text-status-warn" />
        {approval.node}
        <span className="text-xs text-status-warn shrink-0 ml-auto">{t('workflow.approvalCount', { n: count })}</span>
      </h2>
      <p className="text-sm text-fg-secondary">{t('workflow.reviewInput')}</p>
      <textarea aria-label={t('workflow.approvalParams')} className="glass w-full h-36 rounded-lg p-3 text-sm font-mono resize-y"
        value={draft} spellCheck={false} disabled={busy} onChange={e => { setDraft(e.target.value); setError(''); }} />
      <input aria-label={t('workflow.rejectReasonPlaceholder')} placeholder={t('workflow.rejectReasonPlaceholder')}
        className="glass w-full px-3 py-2 text-sm rounded-lg" value={reason} disabled={busy} onChange={e => setReason(e.target.value)} />
      {error && <p role="alert" className="text-sm text-status-danger">{error}</p>}
      <div className="flex items-center gap-4 text-sm">
        <button className="new-task-link" disabled={busy} onClick={() => decide(true)}>{t('workflow.approve')}</button>
        <button className="text-status-danger" disabled={busy} onClick={() => decide(false)}>{t('workflow.reject')}</button>
        {busy && <span role="status" className="text-xs text-fg-muted">{t('approvals.sending')}</span>}
      </div>
    </section>
  );
}

function NodeResult({ node }: { node: GraphNode }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const { status, outputs } = node;
  const label = status === 'skipped' ? 'workflow.skipped' : status === 'pending' ? 'workflow.waiting' : statusLabels[status];
  return (
    <li className="py-3">
      <button type="button" disabled={outputs == null} aria-expanded={open}
        onClick={() => setOpen(!open)} title={outputs == null ? undefined : t('workflow.raw')}
        className="flex w-full items-center text-sm gap-2 text-left enabled:hover:text-brand">
        <StatusIcon status={status} />
        <span className="truncate font-medium">{node.id}</span>
        <span className="truncate text-fg-muted">{node.skill}</span>
        <span className="ml-auto shrink-0 text-xs text-fg-secondary">{t(label)}</span>
        <ChevronRight className={`w-4 h-4 shrink-0 transition-transform ${open ? 'rotate-90' : ''} ${outputs == null ? 'invisible' : ''}`} />
      </button>
      {node.error && <p className="text-sm break-words mt-2 text-status-danger">{node.error}</p>}
      <Fold open={open}>
        {open && <pre className="whitespace-pre-wrap break-all text-xs p-3 mt-2 bg-bg-panel rounded-lg max-h-60 overflow-auto">
          {typeof outputs === 'string' ? outputs : JSON.stringify(outputs, null, 2)}
        </pre>}
      </Fold>
    </li>
  );
}

export function WorkflowExecution({ runId, retry }: { runId: string; retry: () => void }) {
  const { t } = useI18n();
  const { events, snapshot, connected, loadError } = useRunStream(runId);
  const [history, setHistory] = useState<RunEventItem[]>([]);
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState('');
  const graph = snapshot?.graph;

  const view = useMemo(() => {
    const unique = new Map<string, RunEventItem>();
    for (const e of [...history, ...events]) if (e.runId === runId) unique.set(e.eventId, e);
    return graphView(graph?.nodes.map(n => ({ id: n.id, skill: n.skill, status: 'pending' })) ?? [],
      [...unique.values()].sort((a, b) => a.seq - b.seq));
  }, [runId, history, events, graph]);
  const end = view.status || (snapshot && terminal.includes(snapshot.status) ? snapshot.status : '');
  const approval = !end && view.approvals[0];
  const status = end || (approval ? 'waiting_human' : 'running');

  // 实时通知断开或迟到时，从持久化的事件补齐节点和审批状态。
  useEffect(() => {
    if (end || !graph) return;
    let current = true;
    let fetching = false;
    const timer = window.setInterval(async () => {
      if (document.hidden || fetching) return;
      fetching = true;
      try {
        const d = await api.getRun(runId);
        if (current && d.run?.id === runId) setHistory(d.events ?? []);
      } catch { /* 实时流仍会继续 */ }
      finally { fetching = false; }
    }, 5000);
    return () => { current = false; window.clearInterval(timer); };
  }, [runId, graph, end]);

  const cancel = async () => {
    setStopping(true);
    setError('');
    try { await api.cancelRun(runId); }
    catch (err: any) { setError(err.message); setStopping(false); }
  };
  const workspace = snapshot?.workspace_id;
  return (
    <div className="work-page tool-page">
      <div className="flex gap-3 text-sm justify-between text-fg-secondary">
        <Link className="flex gap-2 items-center hover:text-brand" to="/workflows">
          <ArrowLeft className="w-4 h-4" />{t('workflow.editDraft')}
        </Link>
        {graph && <Link className="hover:text-brand" to={'/tasks/' + encodeURIComponent(runId)}>{t('workflow.details')}</Link>}
      </div>
      {!graph ? (loadError || snapshot
        ? <p role="alert" className="work-error">{t('workflow.readFailed')}<button onClick={retry}>{t('tasks.retry')}</button></p>
        : <p role="status" className="text-fg-muted">{t('tasks.loading')}</p>
      ) : <>
        <header className="work-heading">
          <h1 className="min-w-0 break-words">{snapshot.goal || t('app.nav.workflow')}</h1>
          <div className="flex items-center gap-3 text-sm shrink-0">
            {!end && !connected && <span className="text-xs text-fg-muted">{t('workflow.connecting')}</span>}
            <span className="inline-flex gap-1.5 items-center" role="status">
              <StatusIcon status={status} />{t(status === 'interrupted' ? 'workflow.interrupted' : statusLabels[status])}
            </span>
            {!end && <button className="flex items-center gap-1 text-fg-secondary" disabled={stopping} onClick={cancel}>
              <Square className="w-3 h-3" />{t('workflow.stop')}
            </button>}
          </div>
        </header>
        {(error || view.error) && <p role="alert" className="work-error break-all">{error || view.error}</p>}
        <div className="flow-view">
          <section>
            <h2 className="mb-4">{t('workflow.execution')}</h2>
            <AgentDag
              agents={view.nodes.map(n => ({ agentId: n.id, name: n.id, assignedSkills: [n.skill] }))}
              edges={graph.edges}
              agentStatuses={Object.fromEntries(view.nodes.map(n => [n.id, n.status]))}
              progressByAgent={{}}
            />
          </section>
          <div className="min-w-0 space-y-7">
            {approval && <ApprovalForm key={approval.approvalId} runId={runId} approval={approval} count={view.approvals.length} />}
            {workspace && view.files.size > 0 && <section>
              <h2 className="mb-3">{t('workflow.files')}</h2>
              {[...view.files].map(([rel, file]) => (
                <a key={rel} download={file.name} className="flow-file" title={rel}
                  href={'/api/workspaces/' + encodeURIComponent(workspace) + '/raw?' + new URLSearchParams({ path: rel, download: '1' })}>
                  <FileText className="w-5 h-5 text-fg-secondary" />
                  <span className="truncate">{file.name}</span>
                  <span className="truncate text-xs text-fg-muted">{file.node}</span>
                  <Download className="ml-auto w-4 h-4" />
                </a>
              ))}
            </section>}
            <section>
              <h2 className="mb-2">{t('workflow.outputs')}</h2>
              <ol className="divide-y divide-glass-border">{view.nodes.map(n => <NodeResult key={n.id} node={n} />)}</ol>
            </section>
          </div>
        </div>
      </>}
    </div>
  );
}
