import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api/client';
import { promptText } from './session-select';

export interface HistoryRun {
  id: string;
  goal: string;
  status: string;
  mode: string;
  session_id: string;
  workspace_id?: string | null;
  automation_session?: boolean;
  parent_run_id: string | null;
  fork_from_seq?: number | null;
  created_at: string;
}

interface History {
  items: HistoryRun[];
  sessions: Record<string, { title: string; count: number }>;
  supportsFollowUp: boolean;
  total: number;
}

const empty: History = { items: [], sessions: {}, supportsFollowUp: false, total: 0 };

// 对话与回溯共用同一份索引格式。只拉摘要，翻页保留旧内容，刷新时避免迟到的请求覆盖新状态。
export function useSessionIndex() {
  const [index, setIndex] = useState<History>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const sequence = useRef(0);
  useEffect(() => () => { sequence.current++; }, []);
  const load = useCallback(async (previous?: History) => {
    const seq = ++sequence.current;
    setLoading(true);
    try {
      const offset = previous?.items.length ?? 0;
      const res = await api.listRuns({ limit: 200, offset, hasSession: true, mode: 'free', summary: true });
      if (seq !== sequence.current) return;
      const rows: HistoryRun[] = (res.items ?? [])
        .filter((r: HistoryRun) => r.mode !== 'graph' && r.session_id)
        .map((r: HistoryRun) => ({ ...r, goal: promptText(r.goal) }));
      const titles = res.sessions ?? {};
      for (const id of Object.keys(titles)) titles[id] = { ...titles[id], title: promptText(titles[id].title) };
      setIndex(current => {
        const old = previous ?? current;
        const keep = !previous && old && old.items.length > 200 && rows.length === 200 && res.total >= old.total;
        const merged = previous ? [...previous.items, ...rows] : rows;
        const byId = new Map(merged.map(r => [r.id, r]));
        if (keep) for (const row of old.items) {
          if (!byId.has(row.id)) byId.set(row.id, row);
        }
        const items = [...byId.values()];
        return {
          items,
          sessions: { ...(previous || keep ? old?.sessions : {}), ...titles },
          supportsFollowUp: (res.supportsFollowUp ?? old?.supportsFollowUp) === true,
          total: rows.length ? res.total ?? items.length : items.length,
        };
      });
      setError(false);
    } catch { if (seq === sequence.current) setError(true); }
    finally { if (seq === sequence.current) setLoading(false); }
  }, []);
  const refresh = useCallback(() => load(), [load]);
  return { index: index ?? empty, ready: !!index, error, loading, refresh,
    hasMore: !!index && index.items.length < index.total, more: () => load(index) };
}
