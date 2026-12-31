import { useEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { Search, ArrowUpRight } from 'lucide-react';
import { api } from '../api/client';
import { taskPath } from '../hooks/session-select';
import { useI18n } from '../i18n';
import { statusLabels, type TaskSummary } from './TaskRow';

export const toolRoutes = [
  ['/dashboard', 'app.nav.dashboard'], ['/tasks', 'app.nav.tasks'], ['/approvals', 'app.nav.approvals'],
  ['/skills', 'app.nav.skills'], ['/skill-builder', 'app.nav.skillBuilder'], ['/workflows', 'app.nav.workflow'],
  ['/connectors', 'app.nav.connectors'], ['/hooks', 'app.nav.hooks'], ['/time-travel', 'app.nav.timeTravel'],
] as const;

export function TaskFinder() {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const location = useLocation();
  useEffect(() => { setOpen(false); }, [location.key]);
  useEffect(() => {
    const shortcut = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || !(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== 'k') return;
      if (document.querySelector('dialog[open], [role=dialog], .fixed.inset-0.z-50')) return;
      e.preventDefault();
      setOpen(true);
    };
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, []);

  return <>
    <button className="find-task" onClick={() => setOpen(true)} title={t('app.findTask') + ' (Ctrl+K)'}
      aria-label={t('app.findTask')} aria-keyshortcuts="Control+k Meta+k" aria-haspopup="dialog">
      <Search className="w-[18px] h-[18px]" />
      <span className="expanded-only">{t('app.find')}</span>
      <kbd className="expanded-only ml-auto text-xs text-fg-muted">Ctrl K</kbd>
    </button>
    {open && <FinderDialog close={() => setOpen(false)} />}
  </>;
}

function FinderDialog({ close }: { close: () => void }) {
  const { t } = useI18n();
  const navigate = useNavigate();
  const dialog = useRef<HTMLDialogElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [query, setQuery] = useState('');
  const [retry, setRetry] = useState(0);
  const [error, setError] = useState(false);
  const [items, setItems] = useState<TaskSummary[]>();
  const [index, setIndex] = useState(0);
  const q = query.trim();
  const tools = q ? toolRoutes.filter(([path, label]) => [path, t(label)].some(s => s.toLowerCase().includes(q.toLowerCase()))) : [];
  const count = (items?.length ?? 0) + tools.length;
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    el.querySelector('input')!.focus();
    return () => el.close();
  }, []);
  useEffect(() => {
    let active = true;
    setItems(undefined);
    setError(false);
    setIndex(0);
    const timer = window.setTimeout(() => {
      api.listTasks({ limit: 8, q: q || undefined })
        .then(res => { if (active) setItems(res.items); })
        .catch(() => { if (active) setError(true); });
    }, q ? 160 : 0);
    return () => { active = false; window.clearTimeout(timer); };
  }, [q, retry]);
  useEffect(() => { list.current?.children[index]?.scrollIntoView?.({ block: 'nearest' }); }, [index]);

  return (
    <dialog ref={dialog} aria-label={t('app.findTask')} className="task-finder" onCancel={close}
      onClick={e => { if (e.target === dialog.current) close(); }}
      onKeyDown={e => { if (e.key === 'Escape' && !e.nativeEvent.isComposing) { e.preventDefault(); close(); } }}>
      <div className="p-3">
        <div className="flex items-center gap-2 px-2 mb-2">
          <Search className="w-5 h-5 text-fg-muted" />
          <input role="combobox" aria-autocomplete="list" aria-controls="task-results" aria-expanded="true"
            aria-activedescendant={index < count ? 'task-result-' + index : undefined}
            placeholder={t('tasks.search')} aria-label={t('tasks.search')} value={query}
            className="flex-1 min-w-0 py-2 px-2 text-[15px] rounded-lg"
            onChange={e => setQuery(e.target.value)} onKeyDown={e => {
              if (!count || e.nativeEvent.isComposing) return;
              if (e.key === 'Enter') {
                e.preventDefault();
                const task = items?.[index];
                const page = tools[index - (items?.length ?? 0)];
                if (task) navigate(taskPath(task));
                else if (page) navigate(page[0]);
              }
              if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault();
                setIndex((index + (e.key === 'ArrowDown' ? 1 : -1) + count) % count);
              }
            }} />
          <button onClick={close} aria-label={t('app.close')} className="chat-icon text-xs">Esc</button>
        </div>
        {error && <div role="alert" className="work-error">{t('tasks.loadFailed')}<button onClick={() => setRetry(n => n + 1)}>{t('tasks.retry')}</button></div>}
        {!error && <p role="status" className="text-xs text-fg-muted px-3 py-2">
          {t(!items ? 'tasks.loading' : !items.length && tools.length ? 'app.moreTools' : !items.length ? (q ? 'tasks.noMatches' : 'tasks.emptyTitle') : q ? 'tasks.title' : 'app.recent')}
        </p>}
        <div id="task-results" role="listbox" aria-label={t('tasks.title')} ref={list} className="max-h-[46dvh] overflow-y-auto">
          {items?.map((task, i) => (
            <Link key={task.taskId} id={'task-result-' + i} role="option" tabIndex={-1} aria-selected={index === i}
              to={taskPath(task)} className="flex items-center gap-4 px-3 py-3 text-sm rounded-lg hover:bg-bg-raise aria-selected:bg-bg-elev">
              <span className="truncate flex-1" title={task.goal}>{task.goal}</span>
              <span className="text-xs text-fg-muted">{t(statusLabels[task.status] || task.status)}</span>
            </Link>
          ))}
          {tools.map(([path, label], i) => {
            const pos = (items?.length ?? 0) + i;
            return <Link key={path} role="option" tabIndex={-1} id={'task-result-' + pos} aria-selected={index === pos}
              to={path} className="flex gap-2 items-center p-3 rounded-lg aria-selected:bg-bg-elev">
              <ArrowUpRight size={15} />{t(label)}
            </Link>;
          })}
        </div>
        <div className="flex items-center gap-4 justify-between p-3 pb-1.5 mt-2 text-xs text-fg-muted">
          <span>↑ ↓ {t('app.choose')}　↵ {t('app.openTask')}</span>
          <Link to={q ? '/tasks?' + new URLSearchParams({ q }) : '/tasks'} className="inline-flex gap-1 hover:text-brand">
            {t(q ? 'app.showMatches' : 'tasks.title')}<ArrowUpRight className="w-3.5 h-3.5" />
          </Link>
        </div>
      </div>
    </dialog>
  );
}
