import { Link } from 'react-router-dom';
import { CircleCheck, CircleHelp, CirclePause, CircleX, Clock3, LoaderCircle, MinusCircle } from 'lucide-react';
import { taskPath } from '../hooks/session-select';
import { useI18n } from '../i18n';

export interface TaskSummary {
  taskId: string;
  sessionId?: string;
  goal: string;
  mode?: string;
  status: string;
  createdAt: string;
}

export const statusLabels: Record<string, string> = {
  created: 'tasks.statusCreated', planning: 'tasks.statusPlanning', executing: 'tasks.statusExecuting',
  completed: 'tasks.statusCompleted', failed: 'tasks.statusFailed', cancelled: 'tasks.statusCancelled',
  waiting_human: 'tasks.statusWaitingHuman', paused: 'tasks.statusPaused', pending: 'dashboard.statusPending',
  running: 'dashboard.statusRunning', suspended: 'dashboard.statusSuspended',
};

const statuses: Record<string, [typeof CircleCheck, string]> = {
  completed: [CircleCheck, 'text-fg-muted'],
  failed: [CircleX, 'text-status-danger'],
  cancelled: [MinusCircle, 'text-fg-muted'],
  paused: [CirclePause, 'text-status-warn'],
  waiting_human: [CircleHelp, 'text-status-warn'],
  executing: [LoaderCircle, 'text-status-info'],
  planning: [Clock3, 'text-status-info'],
};

export function TaskRow({ task }: { task: TaskSummary }) {
  const { t, lang } = useI18n();
  const [Icon, color] = statuses[task.status] ?? [Clock3, 'text-fg-muted'];
  const date = new Date(task.createdAt);
  const kind = task.mode === 'free' ? 'tasks.conversation' : task.mode === 'graph' ? 'tasks.workflow' : 'tasks.legacy';
  return (
    <Link to={taskPath(task)} className="task-row">
      <div className="min-w-0">
        <p className="truncate text-sm font-medium" title={task.goal}>{task.goal}</p>
        <div className="flex items-center gap-2 text-xs text-fg-muted mt-1.5">
          <span>{t(kind)}</span>
          {Number.isFinite(date.getTime()) && <time dateTime={task.createdAt} title={date.toLocaleString(lang)}>
            {date.toLocaleString(lang, { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })}
          </time>}
        </div>
      </div>
      <span className={`flex items-center gap-1.5 text-xs shrink-0 ${color}`}>
        <Icon className="w-3.5 h-3.5" />{t(statusLabels[task.status] || task.status)}
      </span>
    </Link>
  );
}
