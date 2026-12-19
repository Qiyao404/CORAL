import { useEffect, useState } from 'react';
import { api } from '../api/client';

// 仅在任务状态变化时对账。两代任务及自动化会话的范围与控制台一致。
const statusEvent = /^(?:run|task)\.(?:created|started|planning|executing|completed|failed|cancelled)$|^tool\.approval_(?:required|resolved)$|^question\.(?:asked|answered)$/;

export function useGlobalStream() {
  const [wsConnected, setWsConnected] = useState(false);
  const [runningTasks, setRunningTasks] = useState(0);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    let socket: WebSocket | undefined;
    let reconnect: number;
    let refresh: number | undefined;
    let request = 0;
    let disposed = false;
    let opened = false;

    async function recount() {
      const version = ++request;
      try {
        const stats = await api.stats();
        if (disposed || request !== version) return;
        const counts = stats.tasks.byStatus;
        setRunningTasks((counts.planning ?? 0) + (counts.executing ?? 0));
      } catch { /* 短暂离线时保留上次的计数 */ }
    }

    function connect() {
      if (disposed) return;
      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      let ws: WebSocket;
      try { ws = new WebSocket(`${protocol}//${window.location.host}/ws/events?scope=tasks`); }
      catch { void recount(); return; }
      socket = ws;
      ws.onopen = () => {
        if (disposed || socket !== ws) return;
        setWsConnected(true);
        if (opened) setRevision(n => n + 1);
        opened = true;
        void recount();
      };
      ws.onmessage = msg => {
        if (disposed || socket !== ws || refresh !== undefined) return;
        try {
          if (!statusEvent.test(JSON.parse(msg.data).type)) return;
          refresh = window.setTimeout(() => {
            refresh = undefined;
            setRevision(n => n + 1);
            void recount();
          }, 250);
        } catch { /* 丢弃无效消息 */ }
      };
      ws.onclose = () => {
        if (disposed || socket !== ws) return;
        setWsConnected(false);
        request++;
        window.clearTimeout(refresh);
        refresh = undefined;
        reconnect = window.setTimeout(connect, 3000);
      };
      ws.onerror = () => ws.close();
    }
    connect();
    return () => {
      disposed = true;
      window.clearTimeout(reconnect);
      window.clearTimeout(refresh);
      socket?.close();
    };
  }, []);

  return { wsConnected, runningTasks, revision };
}
