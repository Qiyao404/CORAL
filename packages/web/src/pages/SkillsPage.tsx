import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Search, MessageSquarePlus, ChevronDown, Pencil, Trash2, Play, Plus, ShieldAlert, AlertTriangle, History as HistoryIcon, RotateCcw } from 'lucide-react';
import { api, type SkillAdoption } from '../api/client';
import { useI18n } from '../i18n';
import { EvolutionProposals } from '../components/EvolutionProposals';
import { matchesSkill, skillLabel, skillSummary } from '../components/skill-choice';
import { Button, Modal, Drawer, Textarea, Input, EmptyState, Skeleton } from '../components/ui';

const modeLabels: Record<string, string> = {
  llm_only: 'skills.modeLlmOnly',
  script: 'skills.modeScript',
  hybrid: 'skills.modeHybrid',
};

const statusLabels: Record<string, string> = {
  stable: 'skills.statusStable',
  experimental: 'skills.statusExperimental',
  deprecated: 'skills.statusDeprecated',
};

const sourceLabels: Record<string, string> = {
  builtin: 'skills.sourceBuiltin',
  user: 'skills.sourceUser',
};

type SourceFilter = '' | 'builtin' | 'user';

export default function SkillsPage() {
  const { t } = useI18n();
  const [skills, setSkills] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState<SourceFilter>('');
  const [search, setSearch] = useState('');
  const [domain, setDomain] = useState('');
  const [listFailed, setListFailed] = useState(false);
  const domains = [...new Set(skills.map(s => s.domain).filter(Boolean))].sort();
  const visible = skills.filter(s => (!domain || s.domain === domain) && matchesSkill(s, search, t));

  const [testing, setTesting] = useState<{ name: string; input: string } | null>(null);
  const [testResult, setTestResult] = useState<any>(null);
  const [testRunning, setTestRunning] = useState(false);

  const [editing, setEditing] = useState<any>(null);
  const [editForm, setEditForm] = useState({ promptContent: '', frontmatterText: '' });
  const [saving, setSaving] = useState(false);
  const [confirmName, setConfirmName] = useState('');
  const [editError, setEditError] = useState('');

  const [deleting, setDeleting] = useState<any>(null);
  // 版本历史（演化提议的安全网）：列表 + diff + 回滚
  const [history, setHistory] = useState<{ name: string; versions: Array<{ file: string; mtime: string; content: string; diff: string }>; currentChars: number; adoptions: SkillAdoption[] } | null>(null);
  const [historyBusy, setHistoryBusy] = useState<string | null>(null);
  const [historyMsg, setHistoryMsg] = useState('');

  const openHistory = async (name: string, keepMsg = false) => {
    if (!keepMsg) setHistoryMsg('');
    try {
      const r = await api.getSkillHistory(name);
      setHistory({ name, versions: r.versions ?? [], currentChars: r.currentChars ?? 0, adoptions: r.adoptions ?? [] });
    } catch (err: any) {
      setHistoryMsg(err.message);
    }
  };
  const doRollback = async (name: string, file: string) => {
    setHistoryBusy(file);
    setHistoryMsg('');
    try {
      const r = await api.rollbackSkill(name, file);
      const msg = t('skills.rollbackDone', { file: r.restoredFrom }) + (r.note ? `（${r.note}）` : '');
      await openHistory(name, true); // true = 保留成功消息不被 openHistory 清空
      setHistoryMsg(msg);            // openHistory 完成后再设（不被覆盖）
    } catch (err: any) {
      setHistoryMsg(err.message);
    } finally {
      setHistoryBusy(null);
    }
  };
  const [deleteConfirmName, setDeleteConfirmName] = useState('');
  const [deleteError, setDeleteError] = useState('');

  const loadSeq = useRef(0);
  const loadSkills = () => {
    const mySeq = ++loadSeq.current; // 审查 P3：筛选竞态守卫（catch/finally 也要检查）
    setLoading(true);
    setListFailed(false);
    api.listSkills(filter ? { source: filter } : undefined)
      .then(res => {
        if (mySeq !== loadSeq.current) return;
        setSkills(res.items || []);
      })
      .catch(() => {
        if (mySeq !== loadSeq.current) return; // 旧请求失败不清空新筛选的结果
        setListFailed(true);
        setSkills([]);
      })
      .finally(() => {
        if (mySeq !== loadSeq.current) return; // 旧请求不提前关新请求的 loading
        setLoading(false);
      });
  };

  useEffect(loadSkills, [filter]);

  const openEdit = async (skill: any) => {
    try {
      const full = await api.getSkill(skill.name, true);
      setEditing(full);
      setEditForm({
        promptContent: full.promptContent || '',
        frontmatterText: JSON.stringify(full.frontmatter || {}, null, 2),
      });
      setConfirmName('');
      setEditError('');
    } catch (err: any) {
      alert(t('skills.loadFailed', { msg: err.message }));
    }
  };

  const submitEdit = async () => {
    if (!editing) return;
    setSaving(true);
    setEditError('');
    try {
      let frontmatter: any;
      try {
        frontmatter = JSON.parse(editForm.frontmatterText);
      } catch {
        setEditError(t('skills.invalidFrontmatterJson'));
        setSaving(false);
        return;
      }
      const isBuiltin = editing.source === 'builtin';
      if (isBuiltin && confirmName !== editing.name) {
        setEditError(t('skills.editBuiltinConfirm', { name: editing.name }));
        setSaving(false);
        return;
      }
      await api.updateSkill(editing.name, {
        frontmatter,
        promptContent: editForm.promptContent,
      }, isBuiltin ? confirmName : undefined);
      setEditing(null);
      loadSkills();
    } catch (err: any) {
      setEditError(err.message || t('skills.saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  const submitDelete = async (physical: boolean) => {
    if (!deleting) return;
    setDeleteError('');
    try {
      const isBuiltin = deleting.source === 'builtin';
      if (isBuiltin && deleteConfirmName !== deleting.name) {
        setDeleteError(t('skills.deleteBuiltinConfirm', { name: deleting.name }));
        return;
      }
      await api.deleteSkill(deleting.name, {
        physical,
        confirmBuiltin: isBuiltin ? deleteConfirmName : undefined,
      });
      setDeleting(null);
      setDeleteConfirmName('');
      loadSkills();
    } catch (err: any) {
      setDeleteError(err.message || t('skills.deleteFailed'));
    }
  };

  const runTest = async () => {
    if (!testing) return;
    setTestRunning(true);
    setTestResult(null);
    try {
      const input = JSON.parse(testing.input);
      const result = await api.testSkill(testing.name, input);
      setTestResult(result);
    } catch (err: any) {
      setTestResult({ success: false, error: { message: err.message } });
    }
    setTestRunning(false);
  };

  return (
    <div className="work-page">
      <header className="work-heading">
        <h1>{t('skills.title')}</h1>
        <Link className="new-task-link" to="/skill-builder"><Plus className="w-4 h-4" />{t('skills.create')}</Link>
      </header>
      <EvolutionProposals kinds={['skill_revision', 'skill_new']} />
      <div className="flex items-center flex-wrap gap-3 mb-5">
        <label className="task-search">
          <Search className="w-4 h-4" />
          <input type="search" value={search} placeholder={t('skills.search')} aria-label={t('skills.search')}
            onChange={e => setSearch(e.target.value)} />
        </label>
        <div className="task-filters !pb-0">
          {(['', 'builtin', 'user'] as const).map(source => (
            <button key={source} onClick={() => { setDomain(''); setFilter(source); }} aria-pressed={filter === source}>
              {t(source ? sourceLabels[source] : 'skills.filterAll')}
            </button>
          ))}
          <select value={domain} aria-label={t('skills.allDomains')} data-active={Boolean(domain)} onChange={e => setDomain(e.target.value)}>
            <option value="">{t('skills.allDomains')}</option>
            {domains.map(d => <option key={d} value={d}>{skillLabel(t, d, 'domain')}</option>)}
          </select>
        </div>
        {!loading && !listFailed && <span role="status" className="ml-auto text-xs text-fg-muted">{t('skills.count', { n: visible.length })}</span>}
      </div>
      {loading ? (
        <div className="space-y-4">{[1,2,3,4].map(i => <Skeleton key={i} height="h-20" />)}</div>
      ) : listFailed ? (
        <div role="alert" className="work-error">{t('skills.listFailed')}<button onClick={loadSkills}>{t('tasks.retry')}</button></div>
      ) : visible.length === 0 ? (
        search || domain || filter
          ? <EmptyState title={t('skills.noMatches')} action={<Button variant="secondary" onClick={() => {
              setDomain(''); setFilter(''); setSearch('');
            }}>{t('tasks.reset')}</Button>} />
          : <EmptyState title={t('skills.emptyTitle')} description={t('skills.emptyDesc')} />
      ) : (
        <div className="task-list">
          {visible.map(skill => (
            <article className="skill-row" key={skill.name}>
              <div className="flex items-center gap-3">
                <div className="flex-1 min-w-0">
                  <div className="flex flex-wrap gap-x-3 items-baseline mb-1.5">
                    <h3 className="text-[15px] font-semibold break-all">{skillLabel(t, skill.name)}</h3>
                    {skillLabel(t, skill.name) !== skill.name && <span className="text-xs text-fg-muted break-all">{skill.name}</span>}
                    {skill.domain && <span className="text-xs text-fg-muted">{skillLabel(t, skill.domain, 'domain')}</span>}
                    {skill.source === 'user' && <span className="text-xs text-brand">{t('skills.sourceUser')}</span>}
                    {skill.status !== 'stable' && <span className="text-xs text-status-warn">{t(statusLabels[skill.status] || skill.status)}</span>}
                  </div>
                  <p className="text-[13px] text-fg-secondary leading-relaxed line-clamp-2 break-words" title={skill.description}>{skillSummary(t, skill)}</p>
                </div>
                {skill.status !== 'deprecated' && <Link to={'/chat?' + new URLSearchParams({ new: '1', skill: skill.name })}
                  className="skill-start" aria-label={skill.name + ' · ' + t('skills.useInChat')}>
                  <MessageSquarePlus className="w-4 h-4" />{t('skills.useInChat')}
                </Link>}
              </div>
              <details>
                <summary className="flex gap-1.5 items-center text-xs text-fg-muted hover:text-fg-primary cursor-pointer py-1.5"
                  aria-label={skill.name + ' · ' + t('skills.manage')}>{t('skills.manage')}<ChevronDown className="w-3.5 h-3.5" /></summary>
                <div className="bg-bg-panel rounded-lg p-4 mt-3">
                  <p className="text-sm text-fg-secondary break-words">{skill.description}</p>
                  <div className="flex items-center flex-wrap gap-3 mt-3 text-xs text-fg-muted">
                    <span>v{skill.version}</span>
                    <span>{t(sourceLabels[skill.source] || skill.source)}</span>
                    <span>{t(modeLabels[skill.executionMode] || skill.executionMode)}</span>
                    <span>{t(statusLabels[skill.status] || skill.status)}</span>
                    {skill.consumesCompanyProfile && <span>{t('skills.companyProfile')}</span>}
                    {skill.tags?.join(' · ')}
                  </div>
                  <div className="flex flex-wrap gap-2 mt-4">
                    <Button size="sm" variant="ghost" icon={<Play className="w-4 h-4" />} onClick={() => { setTesting({ name: skill.name, input: '{}' }); setTestResult(null); }}>{t('skills.test')}</Button>
                    <Button size="sm" variant="ghost" icon={<HistoryIcon className="w-4 h-4" />} onClick={() => openHistory(skill.name)}>{t('skills.history')}</Button>
                    <Button size="sm" variant="ghost" icon={<Pencil className="w-4 h-4" />} onClick={() => openEdit(skill)}>{t('skills.edit')}</Button>
                    <Button size="sm" className="ml-auto" variant="danger" icon={<Trash2 className="w-4 h-4" />} onClick={() => { setDeleting(skill); setDeleteConfirmName(''); setDeleteError(''); }}>{t('skills.delete')}</Button>
                  </div>
                </div>
              </details>
            </article>
          ))}
        </div>
      )}

      {/* 测试 Modal */}
      <Modal
        open={!!testing}
        onClose={() => { setTesting(null); setTestResult(null); }}
        title={t('skills.testTitle', { name: testing?.name || '' })}
        width="max-w-2xl"
        footer={
          <>
            <Button variant="ghost" onClick={() => { setTesting(null); setTestResult(null); }}>{t('skills.close')}</Button>
            <Button loading={testRunning} onClick={runTest}>{t('skills.run')}</Button>
          </>
        }
      >
        <div className="space-y-3">
          <label className="block text-xs text-fg-muted">{t('skills.inputJson')}</label>
          <Textarea
            value={testing?.input || '{}'}
            onChange={e => setTesting(t => t ? { ...t, input: e.target.value } : null)}
            rows={6}
            className="font-mono"
          />
          {testResult && (
            <div className="mt-2">
              <div className={`text-sm font-medium mb-1 ${testResult.success ? 'text-status-success' : 'text-status-danger'}`}>
                {testResult.success ? t('skills.execSuccess') : t('skills.execFailed')}
              </div>
              <pre className="bg-bg-panel/60 rounded-lg p-3 text-xs overflow-auto max-h-72 font-mono text-fg-secondary border border-glass-border">
                {JSON.stringify(testResult.data || testResult.error, null, 2)}
              </pre>
              {testResult.meta && (
                <p className="text-xs text-fg-muted mt-2">
                  {t('skills.testMeta', { ms: testResult.meta.durationMs, tokens: testResult.meta.tokensUsed || 0 })}
                </p>
              )}
            </div>
          )}
        </div>
      </Modal>

      {/* 编辑 Drawer */}
      <Drawer
        open={!!editing}
        onClose={() => setEditing(null)}
        title={t('skills.editTitle', { name: editing?.name || '' })}
        width="max-w-4xl"
        footer={
          <>
            <Button variant="ghost" onClick={() => setEditing(null)}>{t('skills.cancel')}</Button>
            <Button loading={saving} onClick={submitEdit}>{t('skills.save')}</Button>
          </>
        }
      >
        {editing && (
          <div className="space-y-4">
            {editing.source === 'builtin' && (
              <div className="p-3 rounded-lg bg-status-warn/10 border border-status-warn/30 flex gap-2 items-start">
                <ShieldAlert className="w-5 h-5 text-status-warn shrink-0 mt-0.5" />
                <div className="text-xs text-status-warn">
                  {t('skills.builtinEditPre')} <b>{t('skills.builtinSkill')}</b>{t('skills.builtinEditMid')}{' '}
                  {t('skills.builtinEditNamePre')} <b className="font-mono">{editing.name}</b> {t('skills.builtinEditConfirmPost')}
                </div>
              </div>
            )}
            {editing.source === 'builtin' && (
              <div>
                <label className="text-xs text-fg-muted block mb-1">{t('skills.confirmSkillName')}</label>
                <Input value={confirmName} onChange={e => setConfirmName(e.target.value)} placeholder={editing.name} />
              </div>
            )}
            <div>
              <label className="text-xs text-fg-muted block mb-1">{t('skills.frontmatterLabel')}</label>
              <Textarea
                value={editForm.frontmatterText}
                onChange={e => setEditForm(f => ({ ...f, frontmatterText: e.target.value }))}
                rows={12}
                className="font-mono text-xs"
              />
            </div>
            <div>
              <label className="text-xs text-fg-muted block mb-1">{t('skills.promptLabel')}</label>
              <Textarea
                value={editForm.promptContent}
                onChange={e => setEditForm(f => ({ ...f, promptContent: e.target.value }))}
                rows={16}
                className="font-mono text-xs"
              />
            </div>
            {editError && <div className="text-sm text-status-danger">{editError}</div>}
          </div>
        )}
      </Drawer>

      {/* 版本历史 Modal（演化提议的安全网：diff 可见 + 一键回滚，回滚前自动备份当前版）；
          顶部是"采纳记录"——每次采纳提议时填的理由，和采纳后是哪一版（2026-12-25） */}
      <Modal
        open={!!history}
        onClose={() => setHistory(null)}
        title={t('skills.historyTitle', { name: history?.name || '' })}
        width="max-w-3xl"
        footer={<Button variant="ghost" onClick={() => setHistory(null)}>{t('skills.close')}</Button>}
      >
        {historyMsg && <p className="text-xs text-status-success mb-2">{historyMsg}</p>}
        {history && history.versions.length === 0 && (
          <p className="text-xs text-fg-muted">{t('skills.historyEmpty')}</p>
        )}
        {(history?.adoptions.length ?? 0) > 0 && (
          <div data-testid="skills-adoptions" className="mb-3 rounded-lg border border-brand/30 bg-bg-panel/40 p-3">
            <div className="text-xs font-medium text-fg-primary mb-1.5">{t('skills.historyAdoptions')}</div>
            <ul className="space-y-1 text-[11px]">
              {history!.adoptions.map(a => (
                <li key={`${a.proposalId}-${a.decidedAt}`} className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                  <span className="text-fg-disabled">{new Date(a.decidedAt).toLocaleString()}</span>
                  <span className="text-fg-primary">
                    {a.kind === 'skill_new'
                      ? t('skills.historyAdoption.new', { version: a.version })
                      : t('skills.historyAdoption.revision', { from: a.previousVersion ?? '—', to: a.version })}
                  </span>
                  <span className="text-fg-secondary">{a.reason || t('skills.historyAdoption.noReason')}</span>
                </li>
              ))}
            </ul>
          </div>
        )}
        <div className="space-y-3">
          {history?.versions.map(v => (
            <div key={v.file} className="rounded-lg border border-glass-border bg-bg-panel/40 p-3">
              <div className="flex items-center justify-between gap-2 mb-2">
                <div className="text-xs">
                  <code className="font-mono text-fg-primary">{v.file}</code>
                  <span className="text-fg-disabled ml-2">{new Date(v.mtime).toLocaleString()}</span>
                </div>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={historyBusy === v.file}
                  icon={<RotateCcw className="w-3.5 h-3.5" />}
                  onClick={() => doRollback(history.name, v.file)}
                >
                  {t('skills.rollback')}
                </Button>
              </div>
              <details className="text-[11px]">
                <summary className="cursor-pointer text-brand hover:underline">{t('skills.historyDiff')}</summary>
                <pre className="mt-1.5 max-h-60 overflow-auto whitespace-pre-wrap font-mono text-fg-secondary bg-bg-panel/70 border border-glass-border rounded-lg p-2.5">{v.diff}</pre>
              </details>
              <details className="text-[11px] mt-1">
                <summary className="cursor-pointer text-fg-muted hover:underline">{t('skills.historyFull')}</summary>
                <pre className="mt-1.5 max-h-60 overflow-auto whitespace-pre-wrap font-mono text-fg-secondary bg-bg-panel/70 border border-glass-border rounded-lg p-2.5">{v.content}</pre>
              </details>
            </div>
          ))}
        </div>
      </Modal>

      {/* 删除 Modal */}
      <Modal
        open={!!deleting}
        onClose={() => setDeleting(null)}
        title={t('skills.deleteTitle')}
        footer={
          <>
            <Button variant="ghost" onClick={() => setDeleting(null)}>{t('skills.cancel')}</Button>
            <Button variant="secondary" onClick={() => submitDelete(false)}>{t('skills.unregisterOnly')}</Button>
            <Button variant="danger" onClick={() => submitDelete(true)}>{t('skills.physicalDelete')}</Button>
          </>
        }
      >
        {deleting && (
          <div className="space-y-3">
            <div className="flex items-start gap-2">
              <AlertTriangle className="w-5 h-5 text-status-warn shrink-0 mt-0.5" />
              <p className="text-sm text-fg-secondary">
                {t('skills.deleteConfirmPrefix')} <b className="text-fg-primary">{deleting.name}</b>（{t(sourceLabels[deleting.source] || deleting.source)}）
              </p>
            </div>
            {deleting.source === 'builtin' && (
              <div>
                <p className="text-xs text-fg-muted mb-1">{t('skills.builtinDeletePre')} <b className="font-mono">{deleting.name}</b> {t('skills.builtinDeletePost')}</p>
                <Input value={deleteConfirmName} onChange={e => setDeleteConfirmName(e.target.value)} placeholder={deleting.name} />
              </div>
            )}
            <ul className="text-xs text-fg-muted list-disc pl-4 space-y-1">
              <li>{t('skills.unregisterHint')}</li>
              <li>{t('skills.physicalDeleteHint', { name: deleting.name })}</li>
            </ul>
            {deleteError && <div className="text-sm text-status-danger">{deleteError}</div>}
          </div>
        )}
      </Modal>
    </div>
  );
}
