import { useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Plus, RefreshCw, Search, X } from 'lucide-react';
import { api } from '../api/client';
import { Button, EmptyState, Skeleton } from '../components/ui';
import { TaskRow, statusLabels, type TaskSummary } from '../components/TaskRow';
import { useI18n } from '../i18n';

const filters = ['', 'waiting_human', 'executing', 'paused', 'completed', 'failed'];
const more = ['planning', 'created', 'cancelled', 'pending', 'running', 'suspended'];
const pageSize = 30;

export default function TasksPage({ revision = 0 }: { revision?: number }) {
  const { t } = useI18n();
  const [params, setParams] = useSearchParams();
  const filter = params.get('status') ?? '';
  const query = params.get('q')?.trim() ?? '';
  const page = Math.max(1, parseInt(params.get('page') ?? '') || 1);
  const [search, setSearch] = useState(query);
  const [retry, setRetry] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [result, setResult] = useState<{ items: TaskSummary[]; total: number }>();
  const input = useRef<HTMLInputElement>(null);
  const show = (status: string, q = search.trim(), p = 1, replace = false) =>
    setParams({ ...(status && { status }), ...(q && { q }), ...(p > 1 && { page: String(p) }) }, { replace });

  useEffect(() => { setSearch(query); }, [query]);
  useEffect(() => {
    if (search.trim() === query) return;
    const timer = setTimeout(() => show(filter, search.trim(), 1, true), 220);
    return () => clearTimeout(timer);
  }, [search, query, filter]);

  useEffect(() => { setResult(undefined); setError(false); }, [filter, page, query]);
  useEffect(() => {
    let current = true;
    const offset = (page - 1) * pageSize;
    setLoading(true);
    api.listTasks({ status: filter || undefined, q: query || undefined, limit: pageSize, offset })
      .then(res => {
        if (!current) return;
        if (offset > 0 && res.total > 0 && offset >= res.total) {
          show(filter, query, Math.ceil(res.total / pageSize), true);
          return;
        }
        setResult(res);
        setError(false);
      })
      .catch(() => { if (current) setError(true); })
      .finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [filter, page, query, revision, retry]);

  const filtered = Boolean(query || filter);
  const refresh = () => setRetry(n => n + 1);
  const reset = () => { setSearch(''); show('', ''); };
  return (
    <div className="work-page">
      <header className="work-heading">
        <h1>{t('tasks.title')}</h1>
        <Link to="/chat?new=1" className="new-task-link"><Plus className="w-4 h-4" />{t('tasks.newTask')}</Link>
      </header>
      <div className="flex items-center gap-3 mb-4">
        <label className="task-search">
          <Search className="w-4 h-4" />
          <input ref={input} type="search" aria-label={t('tasks.search')} placeholder={t('tasks.search')} value={search}
            onChange={e => setSearch(e.target.value)}
            onKeyDown={e => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === 'Enter') show(filter);
              if (e.key === 'Escape') setSearch('');
            }} />
        </label>
        {search && <button className="chat-icon" aria-label={t('tasks.clearQuery')} onClick={() => { setSearch(''); input.current?.focus(); }}><X className="w-4 h-4" /></button>}
        <span role="status" className="ml-auto text-xs text-fg-muted">{result && t('tasks.totalCount', { n: result.total })}</span>
        <button type="button" title={t('tasks.refresh')} aria-label={t('tasks.refresh')} className="chat-icon" disabled={loading} onClick={refresh}>
          <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
        </button>
      </div>
      <div className="task-filters">
        {filters.map(status => <button key={status} aria-pressed={filter === status} onClick={() => show(status)}>
          {t(status ? statusLabels[status] : 'tasks.filterAll')}
        </button>)}
        <select value={more.includes(filter) ? filter : ''} data-active={more.includes(filter)}
          aria-label={t('tasks.moreStatus')} onChange={e => show(e.target.value)}>
          <option disabled value="">{t('tasks.moreStatus')}</option>
          {more.map(k => <option key={k} value={k}>{t(statusLabels[k])}</option>)}
        </select>
      </div>
      {error && <div role="alert" className="work-error">
        {t(result ? 'tasks.refreshFailed' : 'tasks.loadFailed')}
        <button onClick={refresh} disabled={loading}>{t('tasks.retry')}</button>
      </div>}
      <section aria-busy={loading} aria-label={t('tasks.title')} className="task-list">
        {!result && loading && <div className="py-4 space-y-3">{[1,2,3].map(i => <Skeleton key={i} height="h-12" />)}</div>}
        {result?.items.map(task => <TaskRow key={task.taskId} task={task} />)}
        {result && !result.items.length && !error && (filtered
          ? <EmptyState title={t('tasks.noMatches')} action={<Button variant="secondary" onClick={reset}>{t('tasks.reset')}</Button>} />
          : <EmptyState title={t('tasks.emptyTitle')} description={t('tasks.emptyDesc')} />)}
      </section>
      {result && result.total > pageSize && (
        <div className="flex items-center justify-end gap-3 mt-4 text-xs text-fg-secondary">
          <Button size="sm" variant="secondary" disabled={page <= 1} onClick={() => show(filter, query, page - 1)}>{t('tasks.previous')}</Button>
          {page} / {Math.ceil(result.total / pageSize)}
          <Button size="sm" variant="secondary" disabled={page * pageSize >= result.total} onClick={() => show(filter, query, page + 1)}>{t('tasks.next')}</Button>
        </div>
      )}
    </div>
  );
}
