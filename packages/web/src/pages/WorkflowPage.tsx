import { useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Play, CheckCircle2, Loader2, RotateCcw, AlertTriangle, FileCode2, Sparkles, HelpCircle } from 'lucide-react';
import { api } from '../api/client';
import { useRunSubmit } from '../hooks/useRunSubmit';
import { WorkflowExecution } from '../components/WorkflowExecution';
import { useI18n } from '../i18n';
import { zh } from '../i18n/zh.workflow';
import { en } from '../i18n/en.workflow';

const examples = [zh, en].map(dict => dict['workflow.defaultYaml']);
function initialDraft(example: string) {
  const saved = localStorage.getItem('coral.graph.draft');
  // 旧版自动保存了完整示例。仅在整份草稿仍与原示例相同时更新它。
  if (!saved || examples.some(s => saved === s || saved === s.replace('nodes.read.outputs.content', 'nodes.read.outputs.text'))) return example;
  return saved;
}

/**
 * M2-6：Workflow 页 — Graph 模式的创作与运行台。
 * YAML 编辑（本地草稿）→ 服务端校验（拓扑序回显）→ 运行（SSE 直播节点状态 DAG）
 * → 节点审批卡（改参数后继续）→ 结果面板（节点产出）→ 中断 run 一键 resume（M2-5 DoD）。
 */

/** 只提示草稿中的节点名。执行时的节点、连线和参数均以服务端记录为准。 */
function nodesFromYaml(text: string) {
  return Array.from(text.matchAll(/^\s*-\s*id:\s*(\S+)/gm), m => m[1]);
}

/** 使用指引（M2 概念解释 — 用户实测反馈"没看懂"） */
function GuidePanel() {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  if (!open) {
    return (
      <button onClick={() => setOpen(true)} className="text-xs text-fg-muted flex items-center gap-1 cursor-pointer hover:text-brand">
        <HelpCircle className="w-3.5 h-3.5" /> {t('workflow.guideOpen')}
      </button>
    );
  }
  return (
    <div className="glass rounded-xl border border-glass-border p-4 text-xs text-fg-secondary leading-6">
      <div className="flex items-center gap-2 mb-2">
        <HelpCircle className="w-4 h-4 text-brand" />
        <span className="font-medium text-fg-primary">{t('workflow.guideTitle')}</span>
        <span className="flex-1" />
        <button onClick={() => { setOpen(false); }}
          className="text-fg-muted hover:text-fg-primary cursor-pointer">{t('workflow.collapse')}</button>
      </div>
      <p><b>{t('workflow.guideDiffTitle')}</b>{t('workflow.guideDiffA')}<b>{t('workflow.guideDiffB')}</b>{t('workflow.guideDiffC')}</p>
      <p className="mt-2"><b>{t('workflow.guideStepsTitle')}</b>{t('workflow.guideStepsA')}<b>{t('workflow.aiCompose')}</b>{t('workflow.guideStepsB')}<b>{t('workflow.validate')}</b>{t('workflow.guideStepsC')}<b>{t('workflow.runGraph')}</b>{t('workflow.guideStepsD')}</p>
      <p className="mt-2"><b>{t('workflow.guideApprovalTitle')}</b>{t('workflow.guideApprovalA')}<code className="text-brand">permission: approval</code>{t('workflow.guideApprovalB')}<b>{t('workflow.guideApprovalPause')}</b>{t('workflow.guideApprovalC')}<b>{t('workflow.guideApprovalOps')}</b>{t('workflow.guideApprovalD')}</p>
      <p className="mt-2"><b>{t('workflow.guideResumeTitle')}</b>{t('workflow.guideResumeA')}<b>{t('workflow.guideResumeB')}</b>{t('workflow.guideResumeC')}</p>
    </div>
  );
}

export default function WorkflowPage() {
  const { t } = useI18n();
  const [yaml, setYaml] = useState(() => initialDraft(t('workflow.defaultYaml')));
  const example = examples.includes(yaml);
  const [url, setUrl] = useState('https://example.com');
  const [validation, setValidation] = useState<{ ok: boolean; issues: Array<{ path: string; message: string }>; topoOrder?: string[] } | null>(null);
  const [validating, setValidating] = useState(false);
  const [goal, setGoal] = useState('');
  const [params, setParams] = useSearchParams();
  const activeRunId = params.get('run');
  const [retry, setRetry] = useState(0);
  const [resumable, setResumable] = useState<Array<{ runId: string; goal: string; createdAt: string }>>([]);
  const [error, setError] = useState<string | null>(null);
  const [compiling, setCompiling] = useState(false);
  const [starting, setStarting] = useState(false);
  const submitGraph = useRunSubmit(api.createGraphRun);
  const [runInput, setRunInput] = useState(''); // graph.input 运行时覆盖（JSON）
  const [workspaces, setWorkspaces] = useState<Array<{ id: string; name: string }>>([]);
  const [workspaceId, setWorkspaceId] = useState<string>(() => localStorage.getItem('coral.graph.workspaceId') ?? '');
  const edit = useRef(0);

  useEffect(() => { if (!activeRunId) localStorage.setItem('coral.graph.draft', yaml); }, [yaml, activeRunId]);
  useEffect(() => {
    if (activeRunId) return;
    api.listResumable().then((d: any) => setResumable(d.items ?? [])).catch(() => {});
    api.listWorkspaces().then((d: any) => setWorkspaces(d.items ?? [])).catch(() => {});
  }, [activeRunId]);
  useEffect(() => {
    if (workspaceId) localStorage.setItem('coral.graph.workspaceId', workspaceId);
    else localStorage.removeItem('coral.graph.workspaceId');
  }, [workspaceId]);

  const validate = async () => {
    const revision = ++edit.current;
    setValidating(true);
    setValidation(null);
    try {
      const result = await api.validateGraph(yaml);
      if (revision === edit.current) setValidation(result);
    } catch (err: any) {
      if (revision === edit.current) setValidation({ ok: false, issues: [{ path: '$', message: err.message }] });
    } finally {
      setValidating(false);
    }
  };

  /** M2-3：一句话 → AI 编排为 graph YAML（服务端校验 + 自愈重试后返回） */
  const compile = async () => {
    if (!goal.trim()) { setError(t('workflow.errGoalRequired')); return; }
    const revision = ++edit.current;
    setCompiling(true);
    setError(null);
    try {
      const res = await api.compileGraph(goal.trim());
      if (revision !== edit.current) return;
      setYaml(res.yaml);
      setValidation({ ok: true, issues: [], topoOrder: res.graph?.nodes?.map((n: any) => n.id) });
    } catch (err: any) {
      if (revision === edit.current) setError(t('workflow.errCompileFailed', { msg: err.message || '' }));
    } finally {
      setCompiling(false);
    }
  };

  const run = async () => {
    setError(null);
    setValidation(null);
    let input: Record<string, any> | undefined;
    if (example) {
      try {
        const page = new URL(url.trim());
        if (!['http:', 'https:'].includes(page.protocol)) throw new Error();
        input = { url: url.trim() };
      } catch { setError(t('workflow.urlInvalid')); return; }
    } else if (runInput.trim()) {
      try { input = JSON.parse(runInput); } catch { setError(t('workflow.errRunInputJson')); return; }
      if (!input || typeof input !== 'object' || Array.isArray(input)) { setError(t('workflow.errRunInputJson')); return; }
    }
    try {
      edit.current++;
      setStarting(true);
      const title = example ? t('workflow.sampleTitle') + ' · ' + new URL(url.trim()).hostname : yaml.match(/^name:\s*(\S+)/m)?.[1];
      const res = await submitGraph({ goal: goal.trim() || title || 'graph run', graph: yaml, input, workspaceId: workspaceId || undefined }, 'graph');
      setParams({ run: res.runId });
    } catch (err: any) {
      setError(err.message || t('workflow.errCreateFailed'));
    } finally { setStarting(false); }
  };

  const resume = async (runId: string) => {
    if (starting) return;
    setStarting(true);
    setError(null);
    try {
      await api.resumeRun(runId);
      setResumable(prev => prev.filter(r => r.runId !== runId));
      setParams({ run: runId });
    } catch (err: any) {
      setError(err.message);
    } finally { setStarting(false); }
  };

  const previewNodes = useMemo(() => nodesFromYaml(yaml), [yaml]);

  if (activeRunId) {
    if (!/^[\w-]+$/.test(activeRunId)) {
      return <div className="work-page"><p className="work-error" role="alert">{t('workflow.readFailed')}
        <button onClick={() => setParams({})}>{t('workflow.editDraft')}</button></p></div>;
    }
    return <WorkflowExecution key={activeRunId + ':' + retry} runId={activeRunId} retry={() => setRetry(i => i + 1)} />;
  }

  return (
    <div className="work-page tool-page">
      <header className="work-heading"><h1>{t('app.nav.workflow')}</h1></header>
      <GuidePanel />

      {/* 中断 run 恢复条（M2-5） */}
      {resumable.length > 0 && (
        <div className="glass rounded-xl border border-status-warning/30 p-3 space-y-2">
          <p className="text-xs text-fg-secondary flex items-center gap-1.5">
            <AlertTriangle className="w-3.5 h-3.5 text-status-warning" />
            {t('workflow.resumableDetected', { n: resumable.length })}
          </p>
          {resumable.map(r => (
            <div key={r.runId} className="flex items-center gap-2 text-xs">
              <span className="text-fg-primary truncate flex-1">{r.goal}</span>
              <span className="text-fg-muted">{new Date(r.createdAt).toLocaleString()}</span>
              <button disabled={starting || compiling} onClick={() => resume(r.runId)} className="px-2 py-1 rounded-lg bg-brand text-white text-xs flex items-center gap-1 cursor-pointer hover:bg-brand-hover">
                <RotateCcw className="w-3 h-3" /> {t('workflow.resume')}
              </button>
            </div>
          ))}
        </div>
      )}

      <div className="grid grid-cols-2 gap-5">
        {/* YAML 编辑器 */}
        <div className="glass rounded-xl border border-glass-border overflow-hidden flex flex-col">
          <div className="flex items-center gap-2 px-3 py-2 border-b border-glass-border">
            <FileCode2 className="w-4 h-4 text-fg-muted" />
            <span className="text-xs font-medium text-fg-secondary flex-1">{t('workflow.yamlTitle')}</span>
            <button onClick={validate} disabled={validating}
              className="px-2.5 py-1 rounded-lg text-xs glass border border-glass-border hover:border-brand/40 text-fg-secondary cursor-pointer flex items-center gap-1">
              {validating ? <Loader2 className="w-3 h-3 animate-spin" /> : <CheckCircle2 className="w-3 h-3" />} {t('workflow.validate')}
            </button>
          </div>
          <textarea
            value={yaml} aria-label={t('workflow.yamlTitle')}
            onChange={e => { edit.current++; setYaml(e.target.value); setValidation(null); }}
            spellCheck={false}
            className="flex-1 min-h-[340px] bg-transparent p-3 font-mono text-xs text-fg-primary resize-y outline-none leading-5"
          />
          {validation && (
            <div className={`px-3 py-2 text-xs border-t ${validation.ok ? 'border-status-success/30 text-status-success' : 'border-status-danger/30 text-status-danger'}`}>
              {validation.ok
                ? t('workflow.validateOk', { order: (validation.topoOrder ?? []).join(' → ') })
                : validation.issues.map((i, n) => <div key={n}>✗ {i.path}: {i.message}</div>)}
            </div>
          )}
        </div>

        {/* 运行面板 */}
        <div className="glass rounded-xl border border-glass-border p-4 space-y-3 flex flex-col">
          <div className="text-xs font-medium text-fg-secondary">{t('workflow.run')}</div>
          <input
            value={goal}
            aria-label={t('workflow.goalPlaceholder')}
            onChange={e => { if (compiling) edit.current++; setGoal(e.target.value); }}
            placeholder={t('workflow.goalPlaceholder')}
            className="w-full glass border border-glass-border rounded-lg px-3 py-2 text-sm text-fg-primary outline-none focus:border-brand/40"
          />
          {example ? (
            <label className="block space-y-1 text-xs text-fg-secondary">
              <span>{t('workflow.sampleUrl')}</span>
              <input type="url" className="w-full rounded-lg px-3 py-2 text-sm text-fg-primary"
                value={url} onChange={e => { setUrl(e.target.value); setError(null); }} />
            </label>
          ) : <textarea
            value={runInput} aria-label={t('workflow.runInputPlaceholder')}
            onChange={e => setRunInput(e.target.value)}
            placeholder={t('workflow.runInputPlaceholder')}
            spellCheck={false}
            className="w-full h-14 glass border border-glass-border rounded-lg p-2 font-mono text-xs text-fg-primary outline-none focus:border-brand/40 resize-none"
          />}
          <div className="flex items-center gap-2 text-xs">
            <span className="text-fg-muted shrink-0">{t('workflow.artifactDir')}</span>
            <select
              value={workspaceId} aria-label={t('workflow.artifactDir')}
              onChange={e => setWorkspaceId(e.target.value)}
              className="flex-1 glass border border-glass-border rounded-lg px-2 py-1.5 text-xs text-fg-primary outline-none focus:border-brand/40"
            >
              <option value="">{t('workflow.wsTemp')}</option>
              {workspaces.map(w => <option key={w.id} value={w.id}>{t('workflow.wsOption', { name: w.name })}</option>)}
            </select>
          </div>
          <p className="text-xs text-fg-muted">{t(workspaceId ? 'workflow.wsHint' : 'workflow.noFiles')}</p>
          <div className="flex gap-2 flex-wrap">
            <button onClick={compile} disabled={starting || compiling}
              className="px-3 py-1.5 rounded-lg glass border border-glass-border text-xs text-fg-secondary flex items-center gap-1.5 cursor-pointer hover:border-brand/40">
              {compiling ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Sparkles className="w-3.5 h-3.5" />} {t('workflow.aiCompose')}
            </button>
            <button onClick={run} disabled={starting || compiling} aria-busy={starting}
              className="px-3 py-1.5 rounded-lg bg-brand text-bg-base text-xs flex items-center gap-1.5 cursor-pointer hover:bg-brand-hover disabled:opacity-60">
              <Play className="w-3.5 h-3.5" /> {t('workflow.runGraph')}
            </button>
          </div>
          {error && (
            <div className="text-xs text-status-danger bg-status-danger/10 border border-status-danger/30 rounded-lg px-2.5 py-2 break-all">
              {error}
            </div>
          )}

          {/* 编辑态预览（未运行时） */}
          {previewNodes.length > 0 && (
            <div className="text-xs text-fg-muted">
              {example ? t('workflow.sampleSteps') : t('workflow.nodePreview', { nodes: previewNodes.join(' · ') || t('workflow.noNodes') })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
