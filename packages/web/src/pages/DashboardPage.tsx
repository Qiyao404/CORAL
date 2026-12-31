import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { AlertTriangle, Plus, ArrowRight, Sparkles, MessageSquarePlus, Cpu, FolderOpen } from 'lucide-react';
import { api } from '../api/client';
import { Skeleton } from '../components/ui';
import { PendingDecisions } from '../components/PendingDecisions';
import { TaskRow, statusLabels, type TaskSummary } from '../components/TaskRow';
import { useI18n } from '../i18n';

interface Stats {
  tasks: { total: number; byStatus: Record<string, number>; successRate: number };
  agents: { total: number; byStatus: Record<string, number> };
  skills: { total: number; available: number; domains: string[] };
  system: { demoMode: boolean; uptime: number; hasApiKey?: boolean };
}

function Overview({ stats, configuring }: { stats: Stats; configuring: boolean }) {
  const { t } = useI18n();
  const { tasks, skills, agents } = stats;
  return (
    <aside className="work-overview">
      <h2>{t(tasks.total ? 'dashboard.summary' : 'dashboard.setup')}</h2>
      {!tasks.total && <div className="mt-3">
        {!configuring && <Link to="/settings?section=models" className="flex items-center gap-2 py-3 text-sm hover:text-brand">
          <Cpu className="w-4 h-4 text-fg-muted" />{t('settings.llm.title')}<ArrowRight className="ml-auto w-3.5 h-3.5" />
        </Link>}
        <Link to="/settings?section=workspaces" className="flex items-center gap-2 py-3 text-sm hover:text-brand">
          <FolderOpen className="w-4 h-4 text-fg-muted" />{t('settings.section.workspaces')}<ArrowRight className="ml-auto w-3.5 h-3.5" />
        </Link>
      </div>}
      {tasks.total > 0 && <>
        <div className="flex items-start gap-8 py-5">
          <Link to="/tasks" className="hover:text-brand">
            <span className="text-fg-muted text-xs">{t('dashboard.totalTasks')}</span>
            <strong className="block text-2xl mt-1">{tasks.total}</strong>
          </Link>
          <Link to="/tasks?status=completed" className="hover:text-brand">
            <span className="text-fg-muted text-xs">{t('dashboard.successRate')}</span>
            <strong className="block text-2xl mt-1">{tasks.successRate}%</strong>
          </Link>
        </div>
        <div className="pb-4 mb-3 border-b border-glass-border">
          {Object.entries(tasks.byStatus).map(([status, count]) => (
            <Link key={status} to={'/tasks?status=' + encodeURIComponent(status)}
              className="flex items-center gap-3 py-2 text-[13px] text-fg-secondary hover:text-brand">
              {t(statusLabels[status] || status)}
              <div className="flex-1 h-1 rounded-full bg-bg-elev overflow-hidden">
                <div className="h-full rounded-full bg-brand/70" style={{ width: (count / tasks.total) * 100 + '%' }} />
              </div>
              {count}
            </Link>
          ))}
        </div>
      </>}
      <Link to="/skills" className="flex items-center gap-2 text-sm py-3 hover:text-brand">
        <Sparkles className="w-4 h-4 text-fg-muted" />
        {t(tasks.total ? 'dashboard.registeredSkills' : 'dashboard.openSkills')}
        <span className="ml-auto">{skills.available}</span><ArrowRight className="w-3.5 h-3.5" />
      </Link>
      <p className="text-xs text-fg-muted">{t('dashboard.domainCount', { n: skills.domains.length })}</p>
      {agents.total > 0 && <div className="flex flex-wrap justify-between gap-2 mt-5 text-xs text-fg-muted">
        <span>{t('dashboard.agentInstances')} {agents.total}</span>
        <span>{t('dashboard.runningCount', { n: agents.byStatus.running || 0 })}</span>
      </div>}
    </aside>
  );
}

export default function DashboardPage() {
  const { t } = useI18n();
  const [stats, setStats] = useState<Stats>();
  const [recent, setRecent] = useState<TaskSummary[]>();
  const [statsError, setStatsError] = useState(false);
  const [recentError, setRecentError] = useState(false);
  const sequence = useRef(0);
  const load = () => {
    const request = ++sequence.current;
    api.stats().then(next => {
      if (request !== sequence.current) return;
      setStats(next);
      setStatsError(false);
    }).catch(() => { if (request === sequence.current) setStatsError(true); });
    api.listTasks({ limit: 8 }).then(next => {
      if (request !== sequence.current) return;
      setRecent(next.items);
      setRecentError(false);
    }).catch(() => { if (request === sequence.current) setRecentError(true); });
  };
  useEffect(() => {
    load();
    const timer = setInterval(load, 10000);
    return () => { sequence.current++; clearInterval(timer); };
  }, []);

  const start = <Link to="/chat?new=1" className="new-task-link"><Plus className="w-4 h-4" />{t('tasks.newTask')}</Link>;
  const empty = recent?.length === 0 && !recentError;
  const configuring = empty && !stats?.system.demoMode && stats?.system.hasApiKey === false;
  return (
    <div className="work-page">
      <header className="work-heading">
        <h1>{t('dashboard.title')}</h1>
        {!empty && start}
      </header>
      {stats?.system.demoMode && <p className="flex items-center gap-2 text-status-warn text-sm mb-6">
        <AlertTriangle className="w-4 h-4 shrink-0" />{t('dashboard.demo')}
      </p>}
      <PendingDecisions />
      {(recentError || statsError) && <div role="alert" className="work-error">
        {statsError && t('dashboard.statsFailed')}
        {recentError && t(recent ? 'tasks.refreshFailed' : 'tasks.loadFailed')}
        <button onClick={load}>{t('tasks.retry')}</button>
      </div>}
      <div className="overview-grid">
        <section className="min-w-0">
          {empty ? (
            <div className="py-12">
              {configuring ? <Cpu className="w-7 h-7 text-brand mb-5" /> : <MessageSquarePlus className="w-7 h-7 text-brand mb-5" />}
              <h2 className="!text-xl">{t(configuring ? 'dashboard.modelTitle' : 'dashboard.emptyTitle')}</h2>
              <p className="text-sm text-fg-secondary mt-2 mb-6 max-w-lg leading-relaxed">{t(configuring ? 'dashboard.modelHint' : 'dashboard.emptyDesc')}</p>
              {configuring ? <div className="flex gap-6 items-center">
                <Link className="new-task-link" to="/settings?section=models">{t('dashboard.setModel')}<ArrowRight className="w-4 h-4" /></Link>
                <Link to="/chat?new=1" className="text-sm text-fg-secondary hover:text-brand">{t('tasks.newTask')}</Link>
              </div> : start}
            </div>
          ) : <>
            <div className="flex items-center justify-between mb-4">
              <h2>{t('dashboard.recentTasks')}</h2>
              <Link to="/tasks" className="inline-flex items-center gap-2 text-[13px] text-fg-secondary hover:text-brand">
                {t('dashboard.viewAll')}<ArrowRight className="w-3.5 h-3.5" />
              </Link>
            </div>
            <div className="task-list">
              {!recent && !recentError && [1,2,3].map(i => <Skeleton key={i} height="h-12" className="my-4" />)}
              {recent?.map(task => <TaskRow key={task.taskId} task={task} />)}
            </div>
          </>}
        </section>
        {stats && <Overview stats={stats} configuring={configuring} />}
      </div>
    </div>
  );
}
