import { useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Plus, RefreshCw, ChevronRight } from 'lucide-react';
import { taskPath } from '../hooks/session-select';
import { api } from '../api/client';
import { Card, Tag, Button, EmptyState, Skeleton } from '../components/ui';
import { useI18n } from '../i18n';

const statusLabels: Record<string, string> = {
  created: 'tasks.statusCreated', planning: 'tasks.statusPlanning', executing: 'tasks.statusExecuting',
  completed: 'tasks.statusCompleted', failed: 'tasks.statusFailed', cancelled: 'tasks.statusCancelled',
  waiting_human: 'tasks.statusWaitingHuman', paused: 'tasks.statusPaused',
};

const statusVariant: Record<string, 'default' | 'success' | 'warn' | 'danger' | 'info'> = {
  created: 'default',
  planning: 'info',
  executing: 'info',
  completed: 'success',
  failed: 'danger',
  cancelled: 'default',
  waiting_human: 'warn', paused: 'warn',
};

const filterOptions = [
  { value: '', label: 'tasks.filterAll' },
  { value: 'waiting_human', label: 'tasks.statusWaitingHuman' },
  { value: 'executing', label: 'tasks.filterExecuting' },
  { value: 'paused', label: 'tasks.statusPaused' },
  { value: 'completed', label: 'tasks.filterCompleted' },
  { value: 'failed', label: 'tasks.filterFailed' },
  { value: 'planning', label: 'tasks.filterPlanning' },
  { value: 'created', label: 'tasks.statusCreated' },
  { value: 'cancelled', label: 'tasks.statusCancelled' },
];

export default function TasksPage({ revision = 0 }: { revision?: number }) {
  const { t } = useI18n();
  const [tasks, setTasks] = useState<any[]>([]);
  const [total, setTotal] = useState(0);
  const [params, setParams] = useSearchParams();
  const filter = params.get('status') ?? '';
  const page = Math.max(1, parseInt(params.get('page') ?? '') || 1);
  const pageSize = 30;
  const [error, setError] = useState(false);
  const show = (status: string, p = 1) => setParams({ ...(status && { status }), ...(p > 1 && { page: String(p) }) });
  const [loading, setLoading] = useState(true);

  const loadSeq = useRef(0);
  const lastRevision = useRef(revision);
  const loadTasks = (quiet = false) => {
    const mySeq = ++loadSeq.current; // 审查 P3：慢响应后到不覆盖新筛选结果
    if (!quiet) setLoading(true);
    setError(false);
    api.listTasks({ status: filter || undefined, limit: pageSize, offset: (page - 1) * pageSize })
      .then(res => {
        if (mySeq !== loadSeq.current) return;
        setTasks(res.items || []);
        setTotal(res.total || 0);
      })
      .catch(() => { if (mySeq === loadSeq.current) { setError(true); setTotal(0); } })
      .finally(() => { if (mySeq === loadSeq.current) setLoading(false); });
  };

  useEffect(() => {
    loadTasks(revision !== lastRevision.current);
    lastRevision.current = revision;
    return () => { loadSeq.current++; };
  }, [filter, page, revision]);

  return (
    <div className="p-8 max-w-7xl mx-auto animate-fade-in-up">
      <div className="flex items-center justify-between mb-6">
        <div>
          <h1 className="text-2xl font-heading font-bold text-fg-primary">{t('tasks.title')}</h1>
          <p className="text-sm text-fg-muted mt-1">{t('tasks.subtitle')}</p>
        </div>
        <Link to="/chat?new=1" className="new-task-link"><Plus className="w-4 h-4" />{t('tasks.newTask')}</Link>
      </div>

      <Card className="!p-0 overflow-hidden">
        <div className="p-3 border-b border-glass-border flex flex-wrap items-center gap-1">
          {filterOptions.map(opt => (
            <button
              key={opt.value}
              aria-pressed={filter === opt.value}
              onClick={() => show(opt.value)}
              className={`px-3 py-1.5 rounded-lg text-xs font-medium transition-colors cursor-pointer ${
                filter === opt.value
                  ? 'bg-brand-soft text-brand border border-brand/30'
                  : 'text-fg-muted hover:bg-bg-elev/40 border border-transparent'
              }`}
            >
              {t(opt.label)}
            </button>
          ))}
          <span className="ml-auto text-xs text-fg-muted">{!loading && !error && t('tasks.totalCount', { n: total })}</span>
          <button type="button" title={t('tasks.refresh')} aria-label={t('tasks.refresh')} className="p-2 text-fg-secondary hover:text-brand" disabled={loading} onClick={() => loadTasks()}>
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>

        {loading ? (
          <div className="p-6 space-y-3">
            {[1,2,3].map(i => <Skeleton key={i} height="h-12" />)}
          </div>
        ) : error ? (
          <EmptyState title={t('tasks.loadFailed')} action={<Button onClick={() => loadTasks()}>{t('tasks.retry')}</Button>} />
        ) : tasks.length === 0 ? (
          <div className="p-6">
            <EmptyState title={t('tasks.emptyTitle')} description={t('tasks.emptyDesc')} />
          </div>
        ) : (
          <div className="divide-y divide-glass-border">
            {tasks.map(task => (
              <Link
                key={task.taskId}
                to={taskPath(task)}
                className="flex items-center gap-4 p-4 hover:bg-bg-elev/30 transition-colors cursor-pointer"
              >
                <div className="flex-1 min-w-0">
                  <p className="text-sm font-medium text-fg-primary truncate">{task.goal}</p>
                  <p className="text-xs text-fg-muted mt-1">
                    {t(task.mode === 'free' ? 'tasks.conversation' : task.mode === 'graph' ? 'tasks.workflow' : 'tasks.legacy')} · {new Date(task.createdAt).toLocaleString('zh-CN')}
                  </p>
                </div>
                <Tag variant={statusVariant[task.status] || 'default'}>
                  {t(statusLabels[task.status] || task.status)}
                </Tag>
                <ChevronRight className="w-4 h-4 text-fg-muted" />
              </Link>
            ))}
          </div>
        )}
      </Card>
      {!loading && !error && (page > 1 || total > pageSize) && (
        <div className="flex items-center justify-end gap-3 mt-4 text-xs text-fg-secondary">
          <Button size="sm" variant="secondary" disabled={page <= 1} onClick={() => show(filter, page - 1)}>{t('tasks.previous')}</Button>
          {page} / {Math.max(1, Math.ceil(total / pageSize))}
          <Button size="sm" variant="secondary" disabled={page * pageSize >= total} onClick={() => show(filter, page + 1)}>{t('tasks.next')}</Button>
        </div>
      )}
    </div>
  );
}
