import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Pencil, Trash2, Play, Plus, ShieldAlert, AlertTriangle, History as HistoryIcon, RotateCcw } from 'lucide-react';
import { api, type SkillAdoption } from '../api/client';
import { useI18n } from '../i18n';
import { EvolutionProposals } from '../components/EvolutionProposals';
import { Card, Tag, Button, Modal, Drawer, Textarea, Input, EmptyState, Skeleton } from '../components/ui';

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
    api.listSkills(filter ? { source: filter } : undefined)
      .then(res => {
        if (mySeq !== loadSeq.current) return;
        setSkills(res.items || []);
      })
      .catch(() => {
        if (mySeq !== loadSeq.current) return; // 旧请求失败不清空新筛选的结果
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
    <div className="p-8 max-w-7xl mx-auto animate-fade-in-up">
      {/* 演化提议（技能修订 / 新技能草案）— 运行后蒸馏管线产出，人审落地 */}
      <EvolutionProposals kinds={['skill_revision', 'skill_new']} />
      <div className="flex items-center justify-between mb-6 gap-3 flex-wrap">
        <div>
          <h1 className="text-2xl font-heading font-bold text-fg-primary">{t('skills.title')}</h1>
          <p className="text-fg-muted mt-1">{t('skills.subtitle')}</p>
        </div>
        <div className="flex items-center gap-2">
          <div className="flex bg-bg-panel/60 backdrop-blur rounded-lg border border-glass-border p-0.5">
            {[
              { v: '', label: 'skills.filterAll' },
              { v: 'builtin', label: 'skills.sourceBuiltin' },
              { v: 'user', label: 'skills.sourceUser' },
            ].map(f => (
              <button
                key={f.v}
                onClick={() => setFilter(f.v as SourceFilter)}
                className={`px-3 py-1.5 rounded-md text-xs font-medium transition cursor-pointer ${
                  filter === f.v ? 'bg-brand text-white' : 'text-fg-muted hover:text-fg-primary'
                }`}
              >
                {t(f.label)}
              </button>
            ))}
          </div>
          <Link to="/skill-builder">
            <Button icon={<Plus className="w-4 h-4" />}>{t('skills.create')}</Button>
          </Link>
        </div>
      </div>

      {loading ? (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {[1,2,3,4].map(i => <Skeleton key={i} height="h-36" />)}
        </div>
      ) : skills.length === 0 ? (
        <Card>
          <EmptyState title={t('skills.emptyTitle')} description={t('skills.emptyDesc')} />
        </Card>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {skills.map(skill => (
            <Card key={skill.name} className="glass-hover">
              <div className="flex items-start justify-between mb-3 gap-3">
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2 mb-1">
                    <h3 className="font-heading font-semibold text-fg-primary">{skill.name}</h3>
                    <span className="text-xs text-fg-muted">v{skill.version}</span>
                  </div>
                  <p className="text-sm text-fg-secondary line-clamp-2">{skill.description}</p>
                </div>
                <Tag variant={skill.source === 'builtin' ? 'info' : 'brand'}>
                  {t(sourceLabels[skill.source] || skill.source)}
                </Tag>
              </div>
              <div className="flex flex-wrap gap-1.5 mb-3">
                <Tag variant={skill.status === 'stable' ? 'success' : skill.status === 'experimental' ? 'warn' : 'default'}>
                  {t(statusLabels[skill.status] || skill.status)}
                </Tag>
                <Tag variant="info">{t(modeLabels[skill.executionMode] || skill.executionMode)}</Tag>
                <Tag>{skill.domain}</Tag>
                {skill.consumesCompanyProfile && <Tag variant="brand">{t('skills.companyProfile')}</Tag>}
                {(skill.tags || []).slice(0, 3).map((tag: string) => (
                  <Tag key={tag}>{tag}</Tag>
                ))}
              </div>
              <div className="flex justify-end gap-2 pt-2 border-t border-glass-border">
                <Button size="sm" variant="ghost" icon={<Play className="w-4 h-4" />} onClick={() => { setTesting({ name: skill.name, input: '{}' }); setTestResult(null); }}>{t('skills.test')}</Button>
                <Button size="sm" variant="ghost" icon={<HistoryIcon className="w-4 h-4" />} onClick={() => openHistory(skill.name)}>{t('skills.history')}</Button>
                <Button size="sm" variant="secondary" icon={<Pencil className="w-4 h-4" />} onClick={() => openEdit(skill)}>{t('skills.edit')}</Button>
                <Button size="sm" variant="danger" icon={<Trash2 className="w-4 h-4" />} onClick={() => { setDeleting(skill); setDeleteConfirmName(''); setDeleteError(''); }}>{t('skills.delete')}</Button>
              </div>
            </Card>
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
