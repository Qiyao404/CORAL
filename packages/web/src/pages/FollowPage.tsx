import { useState } from 'react';
import { Link } from 'react-router-dom';
import { CalendarClock, CheckCheck, ChevronRight, Clock3, Ellipsis, FileCheck2, Inbox, Loader2, MessageCircleQuestion, Pause, Search } from 'lucide-react';
import { useI18n } from '../i18n';
import { api } from '../api/client';
import { taskPath } from '../hooks/session-select';
import type { Schedule, useFollowUp } from '../hooks/useFollowUp';
import { questionTarget } from '../components/PendingDecisions';
import { RepeatDialog, repeatTime, type Repeat } from '../components/RepeatDialog';

export default function FollowPage({ data, refresh }: ReturnType<typeof useFollowUp>) {
  const { t, lang } = useI18n();
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [draft, setDraft] = useState<Repeat>();
  const perform = async (id: string, action: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(id);
    setError('');
    try { await action(); refresh(); }
    catch (e: any) { setError(e?.message || t('follow.failed')); }
    finally { setBusy(''); }
  };
  if (!data) return <p role="status" className="p-10">{t('app.loading')}</p>;
  const { pending, blocked, tasks, schedules } = data;
  const count = pending.length + blocked.length;
  const active = tasks.filter(r => ['created', 'executing'].includes(r.status));
  const later = tasks.filter(r => !active.includes(r));
  const plans = schedules.items.filter(s => s.kind !== 'webhook');

  function scheduleRow(plan: Schedule) {
    let action: { freshSession?: boolean; goal: string } | undefined;
    try { action = JSON.parse(plan.action_json); } catch { /* 旧计划仍可以去连接器管理 */ }
    const editable = action?.freshSession && /^\d+ \d+ \* \* (\*|[0-6])$/.test(plan.spec);
    const { day, time } = editable ? repeatTime(plan.spec, schedules.offsetMinutes) : { day: 0, time: '' };
    const when = editable ? (day === -1 ? t('repeat.daily') : t('repeat.days').split(',')[day]) + ' ' + time
      : plan.next_fire_at ? new Date(plan.next_fire_at).toLocaleString(lang) : '';
    return <div key={plan.id} data-follow={plan.id} className="follow-row">
      <CalendarClock />
      <div><h3>{plan.name}</h3><p>{plan.enabled ? when : t('repeat.disabled')}</p>
        {plan.last_error && <p role="alert">{plan.last_error}</p>}
      </div>
      {editable
        ? <button data-edit-repeat onClick={() => setDraft({ id: plan.id, name: plan.name, goal: action!.goal, spec: plan.spec, timeZone: schedules.timeZone, offsetMinutes: schedules.offsetMinutes })}>{t('repeat.edit')}</button>
        : <Link to="/connectors?tab=triggers">{t('follow.manage')}</Link>}
      <details className="pop-menu" onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) e.currentTarget.open = false; }}>
        <summary aria-label={t('repeat.more')}><Ellipsis /></summary>
        <div onClick={e => { e.currentTarget.closest('details')!.open = false; }}>
          {plan.last_run_id && <Link to={'/chat?' + new URLSearchParams({ run: plan.last_run_id })}>{t('repeat.latest')}</Link>}
          <Link to="/connectors?tab=triggers">{t('follow.records')}</Link>
          <button disabled={!!busy} onClick={() => perform(plan.id, () => api.toggleTrigger(plan.id, !plan.enabled))}>{t(plan.enabled ? 'repeat.disable' : 'repeat.enable')}</button>
          <button disabled={!!busy} onClick={() => { if (confirm(t('repeat.confirm', { name: plan.name }))) void perform(plan.id, () => api.deleteTrigger(plan.id)); }}>{t('repeat.delete')}</button>
        </div>
      </details>
    </div>;
  }

  return <div className="follow-page">
    <header><h1>{t('app.follow')}</h1><button onClick={() => document.querySelector<HTMLButtonElement>('.find-task')?.click()}><Search />{t('follow.search')}</button></header>
    <div className="follow-list">
      {(data.failed || error) && <p role="alert" className="work-error">{error || t('follow.noData')}
        <button onClick={() => { setError(''); refresh(); }}>{t('tasks.retry')}</button></p>}
      {!!count && <section className="needs-review">
        <h2>{t('follow.needs')} <span>{count}</span></h2>
        {pending.map(item => {
          const question = !!item.questionId;
          const direct = item.kind === 'node' ? '/approvals?' + new URLSearchParams({ approval: item.approvalId! })
            : questionTarget(item) + (item.approvalId ? '&approval=' + encodeURIComponent(item.approvalId) : '');
          return <div key={item.runId + (item.approvalId ?? item.questionId)} data-follow={item.runId} className="follow-row">
            {question ? <MessageCircleQuestion /> : <FileCheck2 />}
            <div><h3>{item.goal || item.file || t('follow.check')}</h3>
              <p>{item.question || (item.file ? t('follow.reviewFile', { file: item.file }) : item.tool ? t('follow.reviewAction', { tool: item.tool }) : t('follow.check'))}</p>
            </div>
            <Link className="review-link" to={direct}>{t(question ? 'follow.reply' : item.file ? 'follow.review' : 'follow.inspect')}</Link><ChevronRight />
          </div>;
        })}
        {blocked.map(row => <div key={row.taskId} data-follow={row.taskId} className="follow-row">
          <Inbox />
          <div><h3>{row.goal}</h3><p>{t(row.endReason === 'delivery_missing' ? 'follow.noFile'
            : row.endReason === 'verification_failed' ? 'follow.notVerified'
            : row.status === 'waiting_human' ? 'follow.check' : 'follow.unfinished')}</p></div>
          <Link className="review-link" to={taskPath(row)}>{t('follow.open')}</Link><ChevronRight />
        </div>)}
      </section>}
      {!!active.length && <section className="running-now"><h2>{t('follow.running')}</h2>
        {active.map(row => <div key={row.taskId} data-follow={row.taskId} className="follow-row">
          <Loader2 className="animate-spin" />
          <Link to={taskPath(row)}><h3>{row.goal}</h3><p>{row.currentStep || t('follow.inProgress')}</p></Link>
          {row.mode === 'free' && <button disabled={!!busy} onClick={() => perform(row.taskId, () => api.cancelRun(row.taskId))}>
            <Pause size={17} />{t('chat.pause')}</button>}
          <ChevronRight />
        </div>)}
      </section>}
      {!!(later.length || plans.length) && <section><h2>{t('follow.later')}</h2>
        {later.map(row => <div key={row.taskId} data-follow={row.taskId} className="follow-row">
          <Clock3 /><div><h3>{row.goal}</h3><p>{t(row.status === 'paused' ? 'follow.paused' : 'follow.unfinished')}</p></div>
          <Link to={taskPath(row)}>{t('follow.open')}</Link><ChevronRight />
        </div>)}
        {plans.map(scheduleRow)}
      </section>}
      {!count && !tasks.length && !plans.length && !data.failed && <div className="follow-clear">
        <CheckCheck size={34} /><h2>{t('follow.clear')}</h2><p>{t('follow.cleared')}</p>
      </div>}
    </div>
    {draft && <RepeatDialog draft={draft} close={() => setDraft(undefined)} onSaved={() => { setDraft(undefined); refresh(); }} />}
  </div>;
}
