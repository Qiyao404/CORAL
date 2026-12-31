import { useEffect, useState } from 'react';
import { api } from '../api/client';

export interface FollowTask {
  taskId: string; sessionId: string; goal: string; mode: 'graph' | 'free'; status: string; endReason?: string; currentStep?: string | null;
}
interface Decision {
  runId: string; sessionId: string | null; goal: string; kind?: 'node' | 'tool';
  tool?: string; file?: string; approvalId?: string; questionId?: string; question?: string;
}
export interface Schedule {
  id: string; name: string; action_json: string; kind: string; spec: string; enabled: number;
  last_error?: string; last_run_id?: string; next_fire_at?: string;
}
interface PlanList { items: Schedule[]; timeZone?: string; offsetMinutes?: number }
interface FollowData {
  pending: Decision[]; blocked: FollowTask[]; tasks: FollowTask[]; schedules: PlanList; failed: boolean; includesPlans: boolean;
}

async function followTasks() {
  const items: FollowTask[] = [];
  for (;;) {
    const page = await api.listTasks({ follow: true, offset: items.length, limit: 200 });
    items.push(...page.items);
    if (!page.items.length || items.length >= (page.total ?? 0)) return items;
  }
}

export function useFollowUp(open: boolean, revision: number) {
  const [tick, refresh] = useState(0);
  const [data, setData] = useState<FollowData>();
  useEffect(() => {
    let sequence = 0;
    const load = async () => {
      const id = ++sequence;
      const results = await Promise.allSettled([
        api.listPendingApprovals(), api.listPendingQuestions(), followTasks(),
        open ? api.listTriggers() as Promise<PlanList> : Promise.resolve({ items: [] } as PlanList),
      ]);
      if (id !== sequence) return;
      const [approvals, questions, tasks, plans] = results;
      const pending: Decision[] = [
        ...approvals.status === 'fulfilled' ? approvals.value.items : [],
        ...questions.status === 'fulfilled' ? questions.value.items : [],
      ];
      const seen = new Set(pending.map(item => item.runId));
      const unique = new Map<string, FollowTask>();
      if (tasks.status === 'fulfilled') for (const row of tasks.value) if (!seen.has(row.taskId)) unique.set(row.taskId, row);
      const blocked: FollowTask[] = [];
      const rest: FollowTask[] = [];
      for (const row of unique.values()) {
        if (row.status === 'failed' || row.status === 'waiting_human' ||
            row.endReason === 'delivery_missing' || row.endReason === 'verification_failed') blocked.push(row);
        else rest.push(row);
      }
      setData({ pending, blocked, tasks: rest, includesPlans: open,
        schedules: plans.status === 'fulfilled' ? plans.value : { items: [] },
        failed: results.some(r => r.status === 'rejected') });
    };
    void load();
    const timer = window.setInterval(load, open ? 10_000 : 30_000);
    return () => { sequence++; window.clearInterval(timer); };
  }, [open, revision, tick]);
  return { data: open && !data?.includesPlans ? undefined : data,
    attention: data ? data.pending.length + data.blocked.length : undefined,
    refresh: () => refresh(n => n + 1) };
}
