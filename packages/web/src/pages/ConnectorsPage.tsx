import { useCallback, useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  Plus, RefreshCw, Trash2, ToggleLeft, ToggleRight, Clock, Webhook,
  Loader2, CheckCircle2, XCircle, AlertTriangle, Copy, HelpCircle,
} from 'lucide-react';
import { api } from '../api/client';
import { useI18n } from '../i18n';
import { newOwnLineId, sessionOptions, type SessionOption } from './trigger-sessions';
import { Tag } from '../components/ui';

/**
 * M3-4/M3-5：连接器页 — MCP 管理 + 触发器（个人 agent 的自动化入口）。
 *  · MCP tab：外部 server 列表/添加/启停/重连/删除/工具预览/最近错误 + MCP 客户端配置片段
 *  · 触发器 tab：定时（interval/cron）与 webhook 列表/创建/启停/触发记录
 */

interface McpServerItem {
  id: string; name: string; transport: 'stdio' | 'http';
  command?: string | null; args_json?: string | null; url?: string | null;
  enabled: number; tool_count?: number | null; last_error?: string | null; tools_preview?: string | null;
}

interface TriggerItem {
  id: string; name: string; enabled: number; kind: 'interval' | 'cron' | 'webhook'; spec: string;
  action_json: string; last_fired_at: string | null; next_fire_at: string | null;
  fire_count: number; last_error: string | null;
  /** 单轮时限（分钟）；null = 不限 */
  max_duration_min?: number | null;
}

/** 使用指引（用户实测反馈"看不懂怎么操作"） */
function GuidePanel({ tab }: { tab: 'mcp' | 'triggers' }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  if (!open) {
    return (
      <button onClick={() => setOpen(true)} className="text-xs text-fg-muted flex items-center gap-1 cursor-pointer hover:text-brand">
        <HelpCircle className="w-3.5 h-3.5" /> {tab === 'mcp' ? t('connectors.guideMcpQuestion') : t('connectors.guideTriggerQuestion')}{t('connectors.guideWithExamples')}
      </button>
    );
  }
  return (
    <div className="glass rounded-xl border border-glass-border p-4 text-xs text-fg-secondary leading-6">
      <div className="flex items-center gap-2 mb-2">
        <HelpCircle className="w-4 h-4 text-brand" />
        <span className="font-medium text-fg-primary">{tab === 'mcp' ? t('connectors.guideMcpTitle') : t('connectors.guideTriggerTitle')}</span>
        <span className="flex-1" />
        <button onClick={() => { setOpen(false); }}
          className="text-fg-muted hover:text-fg-primary cursor-pointer">{t('connectors.collapse')}</button>
      </div>
      {tab === 'mcp' ? (
        <>
          <p><b>{t('connectors.guideMcpWhat')}</b>{t('connectors.guideMcpIntro')}</p>
          <p className="mt-2"><b>{t('connectors.guideTryFirst')}</b>{t('connectors.guideTryDesc')} <code className="text-brand">filesystem</code> {t('connectors.guideTryStdio')} <code className="text-brand">npx</code> {t('connectors.guideTryArgs')} <code className="text-brand">{t('connectors.guideTryPath')}</code> {t('connectors.guideTryConnect')}</p>
          <p className="mt-2 text-fg-muted">{t('connectors.guideFindMore')}</p>
        </>
      ) : (
        <>
          <p><b>{t('connectors.guideTriggerWhat')}</b>{t('connectors.guideTriggerIntroA')} <b>{t('connectors.guideTriggerAuto')}</b>{t('connectors.guideTriggerIntroB')}</p>
          <p className="mt-2"><b>{t('connectors.guideEx1Title')}</b>{t('connectors.guideEx1A')} <code className="text-brand">86400</code> {t('connectors.guideEx1B')}</p>
          <p className="mt-2"><b>{t('connectors.guideEx2Title')}</b>{t('connectors.guideEx2A')}{'{{title}}'}{t('connectors.guideEx2B')}</p>
          <p className="mt-2 text-fg-muted">{t('connectors.guideTriggerListHint')}</p>
        </>
      )}
    </div>
  );
}

export default function ConnectorsPage() {
  const { t } = useI18n();
  const [params, setParams] = useSearchParams();
  const tab = (params.get('tab') ?? localStorage.getItem('coral.connectors.tab')) === 'triggers' ? 'triggers' : 'mcp';
  const [failed, setFailed] = useState({ mcp: false, triggers: false });
  const [ready, setReady] = useState(false);
  const request = useRef(0);
  const [servers, setServers] = useState<McpServerItem[]>([]);
  const [triggers, setTriggers] = useState<TriggerItem[]>([]);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [showAdd, setShowAdd] = useState(false);
  const [mcpClientConfig, setMcpClientConfig] = useState<string | null>(null);
  const [showTriggerAdd, setShowTriggerAdd] = useState(false);

  useEffect(() => { localStorage.setItem('coral.connectors.tab', tab); }, [tab]);

  const refresh = useCallback(async () => {
    const seq = ++request.current;
    const [m, tr] = await Promise.allSettled([api.listMcpServers(), api.listTriggers()]);
    if (seq !== request.current) return;
    if (m.status === 'fulfilled') setServers(m.value.items ?? []);
    if (tr.status === 'fulfilled') setTriggers(tr.value.items ?? []);
    setFailed({ mcp: m.status === 'rejected', triggers: tr.status === 'rejected' });
    setReady(true);
  }, []);
  useEffect(() => { refresh(); }, [refresh]);

  const act = async (fn: () => Promise<any>) => {
    if (busy) return false;
    setBusy(true);
    setMsg(null);
    try {
      const r = await fn();
      if (r?.message) setMsg(r.message);
      await refresh();
      return true;
    } catch (err: any) {
      setMsg(err.message || t('connectors.operationFailed'));
      return false;
    } finally { setBusy(false); }
  };

  return (
    <div className="work-page tool-page">
      <header className="work-heading"><h1>{t('connectors.title')}</h1></header>
      <div className="task-filters !mb-0">
        {([['mcp', 'connectors.tabMcp'], ['triggers', 'connectors.tabTriggers']] as const).map(([k, label]) => (
          <button key={k} aria-pressed={tab === k} onClick={() => { setMsg(null); setParams({ tab: k }); }}>
            {t(label)}
          </button>
        ))}
      </div>
      {msg && <div role="status" className="text-sm text-fg-secondary">{msg}</div>}
      {failed[tab] && <div role="alert" className="work-error">
        {t('connectors.loadFailed')}<button onClick={refresh}>{t('tasks.retry')}</button>
      </div>}
      <GuidePanel tab={tab} />

      {tab === 'mcp' && (
        <div className="space-y-3">
          <div className="flex gap-2">
            <button onClick={() => setShowAdd(a => !a)} className="px-3 py-1.5 rounded-lg bg-brand text-white text-xs flex items-center gap-1.5 cursor-pointer hover:bg-brand-hover">
              <Plus className="w-3.5 h-3.5" /> {t('connectors.addMcpServer')}
            </button>
            <button onClick={() => act(() => api.getMcpClientConfig().then((d: any) => { setMcpClientConfig(JSON.stringify(d.config, null, 2)); return null; }))}
              className="px-3 py-1.5 rounded-lg glass border border-glass-border text-xs text-fg-secondary flex items-center gap-1.5 cursor-pointer hover:border-brand/40">
              <Copy className="w-3.5 h-3.5" /> {t('connectors.mcpClientConfig')}
            </button>
          </div>
          {mcpClientConfig && (
            <pre className="glass border border-glass-border rounded-xl p-3 text-xs text-fg-secondary overflow-x-auto">{mcpClientConfig}</pre>
          )}
          {showAdd && <fieldset disabled={busy}><AddMcpForm onAdd={async payload => {
            if (await act(() => api.addMcpServer(payload))) setShowAdd(false);
          }} /></fieldset>}

          {ready && !failed.mcp && servers.length === 0 && (
            <div className="glass rounded-xl border border-glass-border p-6 text-center text-xs text-fg-muted">
              {t('connectors.mcpEmpty')}
            </div>
          )}
          {servers.map(s => {
            let tools: any[] = [];
            try { tools = s.tools_preview ? JSON.parse(s.tools_preview) : []; } catch { /* 脏数据不炸渲染 */ }
            return (
              <div key={s.id} className="glass rounded-xl border border-glass-border p-3 space-y-2">
                <div className="flex items-center gap-2 text-xs">
                  <Tag variant={s.enabled ? 'success' : 'info'}>{s.enabled ? t('connectors.enabled') : t('connectors.disabled')}</Tag>
                  <span className="font-medium text-fg-primary">{s.name}</span>
                  <Tag variant="brand">{s.transport}</Tag>
                  {s.command && <span className="text-fg-muted font-mono truncate">{s.command}</span>}
                  {s.url && <span className="text-fg-muted truncate">{s.url}</span>}
                  <span className="flex-1" />
                  <button onClick={() => act(() => api.toggleMcpServer(s.id, !s.enabled))} disabled={busy} className="cursor-pointer text-fg-muted hover:text-brand">
                    {s.enabled ? <ToggleRight className="w-4 h-4" /> : <ToggleLeft className="w-4 h-4" />}
                  </button>
                  <button onClick={() => act(() => api.reconnectMcpServer(s.id))} disabled={busy} className="cursor-pointer text-fg-muted hover:text-brand" title={t('connectors.reconnect')}>
                    <RefreshCw className="w-3.5 h-3.5" />
                  </button>
                  <button onClick={() => act(() => api.deleteMcpServer(s.id))} disabled={busy} className="cursor-pointer text-fg-muted hover:text-status-danger" title={t('connectors.delete')}>
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
                <div className="text-[11px] text-fg-muted flex items-center gap-2">
                  {s.last_error
                    ? <span className="text-status-danger flex items-center gap-1"><AlertTriangle className="w-3 h-3" /> {s.last_error.slice(0, 120)}</span>
                    : <span className="flex items-center gap-1"><CheckCircle2 className="w-3 h-3 text-status-success" /> {t('connectors.toolsJoined', { n: s.tool_count ?? 0 })}</span>}
                </div>
                {tools.length > 0 && (
                  <details className="text-[11px] text-fg-secondary">
                    <summary className="cursor-pointer text-fg-muted">{t('connectors.toolsPreview', { n: tools.length })}</summary>
                    <div className="mt-1 space-y-0.5">
                      {tools.map((t: any) => (
                        <div key={t.name} className="flex gap-2"><span className="font-mono text-brand">{t.name}</span><span className="text-fg-muted truncate">{t.description}</span></div>
                      ))}
                    </div>
                  </details>
                )}
              </div>
            );
          })}
        </div>
      )}

      {tab === 'triggers' && (
        <div className="space-y-3">
          <button onClick={() => setShowTriggerAdd(a => !a)} className="px-3 py-1.5 rounded-lg bg-brand text-white text-xs flex items-center gap-1.5 cursor-pointer hover:bg-brand-hover">
            <Plus className="w-3.5 h-3.5" /> {t('connectors.newTrigger')}
          </button>
          {showTriggerAdd && <fieldset disabled={busy}><AddTriggerForm onAdd={async payload => {
            if (await act(() => api.createTrigger(payload))) setShowTriggerAdd(false);
          }} /></fieldset>}

          {ready && !failed.triggers && triggers.length === 0 && (
            <div className="glass rounded-xl border border-glass-border p-6 text-center text-xs text-fg-muted">
              {t('connectors.triggersEmpty')}
            </div>
          )}
          {triggers.map(tr => {
            let action: any = {};
            try { action = JSON.parse(tr.action_json); } catch { /* ignore */ }
            return (
              <div key={tr.id} className="glass rounded-xl border border-glass-border p-3 space-y-1.5">
                <div className="flex items-center gap-2 text-xs">
                  <Tag variant={tr.enabled ? 'success' : 'info'}>{tr.enabled ? t('connectors.enabled') : t('connectors.disabled')}</Tag>
                  {tr.kind === 'webhook'
                    ? <Webhook className="w-3.5 h-3.5 text-fg-muted" />
                    : <Clock className="w-3.5 h-3.5 text-fg-muted" />}
                  <span className="font-medium text-fg-primary">{tr.name}</span>
                  <Tag variant="brand">{tr.kind === 'interval' ? t('connectors.everySeconds', { n: tr.spec }) : tr.kind === 'cron' ? tr.spec : t('connectors.webhookInbound')}</Tag>
                  <span className="flex-1" />
                  <button onClick={() => act(() => api.toggleTrigger(tr.id, !tr.enabled))} disabled={busy} className="cursor-pointer text-fg-muted hover:text-brand">
                    {tr.enabled ? <ToggleRight className="w-4 h-4" /> : <ToggleLeft className="w-4 h-4" />}
                  </button>
                  <button onClick={() => act(() => api.deleteTrigger(tr.id))} disabled={busy} className="cursor-pointer text-fg-muted hover:text-status-danger">
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
                <div className="text-[11px] text-fg-muted truncate">{t('connectors.actionLabel')}{action.goal}</div>
                {tr.kind === 'webhook' && (
                  <div className="text-[11px] font-mono text-fg-secondary break-all">
                    POST /api/hooks/{tr.id} <button className="ml-1 text-brand cursor-pointer" onClick={() => { navigator.clipboard?.writeText(`${window.location.origin}/api/hooks/${tr.id}`); setMsg(t('connectors.webhookCopied')); }}>{t('connectors.copy')}</button>
                  </div>
                )}
                <div className="text-[11px] text-fg-muted flex gap-3 flex-wrap">
                  <span>{t('connectors.firedCount', { n: tr.fire_count })}</span>
                  {tr.last_fired_at && <span>{t('connectors.lastFired')}{new Date(tr.last_fired_at).toLocaleString()}</span>}
                  {tr.next_fire_at && tr.kind !== 'webhook' && <span>{t('connectors.nextFire')}{new Date(tr.next_fire_at).toLocaleString()}</span>}
                  {tr.last_error && <span className="text-status-danger"><XCircle className="w-3 h-3 inline" /> {tr.last_error.slice(0, 80)}</span>}
                </div>
                <TriggerGuards tr={tr} act={act} />
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/**
 * 触发器的护栏在界面上的入口（2026-12-18）：单轮时限（可改）+ 最近几次执行记录（发射 / 跳过 / 失败 / 超时）。
 * 防重叠是自动的——上一轮没跑完就不再开一轮，这里只把"因重叠跳过"如实列出来。
 */
function TriggerGuards({ tr, act }: { tr: TriggerItem; act: (fn: () => Promise<any>) => Promise<any> }) {
  const { t } = useI18n();
  const [minutes, setMinutes] = useState(String(tr.max_duration_min ?? ''));
  const [executions, setExecutions] = useState<Array<{ firedAt: string; runId: string | null; status: string; detail: string | null }> | null>(null);
  const toggleHistory = async () => {
    if (executions) { setExecutions(null); return; }
    const r = await api.listTriggerExecutions(tr.id, 5);
    setExecutions(r.items ?? []);
  };
  const digitsOnly = /^\d*$/.test(minutes.trim());
  const statusLabel: Record<string, string> = {
    started: t('connectors.execStarted'), skipped: t('connectors.execSkipped'), failed: t('connectors.execFailed'), timed_out: t('connectors.execTimedOut'),
  };
  const statusClass: Record<string, string> = {
    started: 'text-status-success', skipped: 'text-status-warn', failed: 'text-status-danger', timed_out: 'text-status-danger',
  };
  return (
    <div className="text-[11px] space-y-1">
      <div className="flex items-center gap-2 flex-wrap">
        <span className="text-fg-muted">{t('connectors.maxDurationLabel')}</span>
        <input type="number" min={1} max={1440} value={minutes} onChange={e => setMinutes(e.target.value)}
          placeholder={t('connectors.maxDurationPlaceholder')} title={t('connectors.maxDurationHint')}
          className="w-24 glass border border-glass-border rounded-lg px-2 py-1 outline-none focus:border-brand/40" />
        <button disabled={!digitsOnly} onClick={() => act(() => api.setTriggerLimit(tr.id, minutes.trim() ? Number(minutes) : null))}
          className="text-brand cursor-pointer hover:underline disabled:opacity-50">{t('connectors.maxDurationSave')}</button>
        <button onClick={toggleHistory} className="text-brand cursor-pointer hover:underline ml-auto">{t('connectors.execHistory')}</button>
      </div>
      {executions && (executions.length === 0 ? (
        <div className="text-fg-muted">{t('connectors.execEmpty')}</div>
      ) : (
        <div className="space-y-0.5">
          {executions.map((e, i) => (
            <div key={i} className="flex gap-2 flex-wrap">
              <span className="font-mono">{new Date(e.firedAt).toLocaleString()}</span>
              <span className={statusClass[e.status] ?? ''}>{statusLabel[e.status] ?? e.status}</span>
              {e.runId && <span className="font-mono text-fg-secondary">{e.runId}</span>}
              {e.detail && <span className="text-fg-muted break-all">{e.detail}</span>}
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

function AddMcpForm({ onAdd }: { onAdd: (payload: any) => void }) {
  const { t } = useI18n();
  const [transport, setTransport] = useState<'stdio' | 'http'>('stdio');
  const [name, setName] = useState('');
  const [command, setCommand] = useState('');
  const [args, setArgs] = useState('');
  const [url, setUrl] = useState('');

  return (
    <div className="glass rounded-xl border border-glass-border p-3 space-y-2 text-xs">
      <div className="flex gap-2">
        <input value={name} onChange={e => setName(e.target.value)} placeholder={t('connectors.mcpNamePlaceholder')}
          className="flex-1 glass border border-glass-border rounded-lg px-2 py-1.5 outline-none focus:border-brand/40" />
        <select value={transport} onChange={e => setTransport(e.target.value as any)} className="glass border border-glass-border rounded-lg px-2 py-1.5">
          <option value="stdio">stdio</option>
          <option value="http">http</option>
        </select>
      </div>
      {transport === 'stdio' ? (
        <>
          <input value={command} onChange={e => setCommand(e.target.value)} placeholder={t('connectors.commandPlaceholder')}
            className="w-full glass border border-glass-border rounded-lg px-2 py-1.5 font-mono outline-none focus:border-brand/40" />
          <input value={args} onChange={e => setArgs(e.target.value)} placeholder={t('connectors.argsPlaceholder')}
            className="w-full glass border border-glass-border rounded-lg px-2 py-1.5 font-mono outline-none focus:border-brand/40" />
        </>
      ) : (
        <input value={url} onChange={e => setUrl(e.target.value)} placeholder={t('connectors.urlPlaceholder')}
          className="w-full glass border border-glass-border rounded-lg px-2 py-1.5 font-mono outline-none focus:border-brand/40" />
      )}
      <div className="flex gap-2">
        <button onClick={() => onAdd({ name, transport, command: command || undefined, args: args ? args.split(/\s+/).filter(Boolean) : undefined, url: url || undefined })}
          className="px-3 py-1.5 rounded-lg bg-brand text-white cursor-pointer hover:bg-brand-hover">{t('connectors.connectAndAdd')}</button>
      </div>
    </div>
  );
}

function AddTriggerForm({ onAdd }: { onAdd: (payload: any) => void }) {
  const { t } = useI18n();
  const [name, setName] = useState('');
  const [kind, setKind] = useState<'interval' | 'cron' | 'webhook'>('interval');
  const [spec, setSpec] = useState('');
  const [goal, setGoal] = useState('');
  // 任务落在哪里（2026-12-25）：每次开新对话 / 接着某条已有会话继续 / 自己起一条对话线。
  // 以前是手填会话 ID 的输入框——界面上根本看不到会话 ID，等于没法用
  const [sessionMode, setSessionMode] = useState<'new' | 'existing' | 'own'>('new');
  const [sessionPick, setSessionPick] = useState('');
  const [ownLineId] = useState(() => newOwnLineId());
  /** 可以续写的会话；null = 还没取 */
  const [sessions, setSessions] = useState<SessionOption[] | null>(null);
  const [sessionsFailed, setSessionsFailed] = useState(false);
  const [maxDuration, setMaxDuration] = useState('');

  useEffect(() => {
    if (sessionMode !== 'existing' || sessions !== null || sessionsFailed) return;
    let stale = false;
    api.listRuns({ limit: 100, hasSession: true, mode: 'free', summary: true })
      .then(res => { if (!stale) setSessions(sessionOptions(res.items ?? [])); })
      .catch(() => { if (!stale) setSessionsFailed(true); });
    return () => { stale = true; };
  }, [sessionMode, sessions, sessionsFailed]);

  const targetSessionId = sessionMode === 'existing' ? sessionPick.trim() : sessionMode === 'own' ? ownLineId : '';

  return (
    <div className="glass rounded-xl border border-glass-border p-3 space-y-2 text-xs">
      <div className="flex gap-2">
        <input value={name} onChange={e => setName(e.target.value)} placeholder={t('connectors.triggerNamePlaceholder')}
          className="flex-1 glass border border-glass-border rounded-lg px-2 py-1.5 outline-none focus:border-brand/40" />
        <select value={kind} onChange={e => setKind(e.target.value as any)} className="glass border border-glass-border rounded-lg px-2 py-1.5">
          <option value="interval">{t('connectors.kindInterval')}</option>
          <option value="cron">cron</option>
          <option value="webhook">webhook</option>
        </select>
      </div>
      {kind !== 'webhook' && (
        <input value={spec} onChange={e => setSpec(e.target.value)}
          placeholder={kind === 'interval' ? t('connectors.specIntervalPlaceholder') : t('connectors.specCronPlaceholder')}
          className="w-full glass border border-glass-border rounded-lg px-2 py-1.5 font-mono outline-none focus:border-brand/40" />
      )}
      <textarea value={goal} onChange={e => setGoal(e.target.value)}
        placeholder={kind === 'webhook' ? t('connectors.goalWebhookPlaceholder') : t('connectors.goalPlaceholder')}
        className="w-full h-16 glass border border-glass-border rounded-lg px-2 py-1.5 outline-none focus:border-brand/40 resize-none" />
      <div className="space-y-1" data-testid="trigger-session-target">
        <div className="text-fg-muted">{t('connectors.sessionTargetLabel')}</div>
        <select data-testid="trigger-session-mode" value={sessionMode} onChange={e => setSessionMode(e.target.value as any)}
          className="w-full glass border border-glass-border rounded-lg px-2 py-1.5 cursor-pointer">
          <option value="new">{t('connectors.sessionMode.new')}</option>
          <option value="existing">{t('connectors.sessionMode.existing')}</option>
          <option value="own">{t('connectors.sessionMode.own')}</option>
        </select>
        {sessionMode === 'existing' && (sessionsFailed ? (
          <p className="text-status-warn">{t('connectors.sessionPickFailed')}</p>
        ) : (
          <>
            <select data-testid="trigger-session-pick" value={sessionPick} onChange={e => setSessionPick(e.target.value)}
              className="w-full glass border border-glass-border rounded-lg px-2 py-1.5 cursor-pointer">
              <option value="">{t('connectors.sessionPickPlaceholder')}</option>
              {(sessions ?? []).map(s => (
                <option key={s.sessionId} value={s.sessionId}>
                  {s.title || s.sessionId} · {new Date(s.lastAt).toLocaleDateString()}
                </option>
              ))}
            </select>
            {sessions !== null && sessions.length === 0 && <p className="text-fg-muted">{t('connectors.sessionPickEmpty')}</p>}
          </>
        ))}
        {sessionMode === 'own' && <p className="text-fg-muted">{t('connectors.sessionMode.ownHint')}</p>}
      </div>
      <input type="number" min={1} max={1440} value={maxDuration} onChange={e => setMaxDuration(e.target.value)}
        placeholder={t('connectors.maxDurationPlaceholder')} title={t('connectors.maxDurationHint')}
        className="w-full glass border border-glass-border rounded-lg px-2 py-1.5 outline-none focus:border-brand/40" />
      <button onClick={() => onAdd({ name, kind, spec: spec || '', action: { mode: 'free', goal, ...(targetSessionId ? { sessionId: targetSessionId } : {}) }, maxDurationMin: maxDuration.trim() ? Number(maxDuration) : null })}
        className="px-3 py-1.5 rounded-lg bg-brand text-white cursor-pointer hover:bg-brand-hover">{t('connectors.create')}</button>
    </div>
  );
}
