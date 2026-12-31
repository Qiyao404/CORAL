import { useEffect, useState } from 'react';

// 仅在任务状态变化时对账。两代任务及自动化会话的范围与控制台一致。
const statusEvent = /^(?:run|task)\.(?:created|started|planning|executing|completed|failed|cancelled)$|^tool\.approval_(?:required|resolved)$|^question\.(?:asked|answered)$/;

export function useGlobalStream() {
  const [wsConnected, setWsConnected] = useState(false);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    let socket: WebSocket | undefined;
    let reconnect: number;
    let refresh: number | undefined;
    let disposed = false;
    let opened = false;

    function connect() {
      if (disposed) return;
      const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      let ws: WebSocket;
      try { ws = new WebSocket(`${protocol}//${window.location.host}/ws/events?scope=tasks`); }
      catch { return; }
      socket = ws;
      ws.onopen = () => {
        if (disposed || socket !== ws) return;
        setWsConnected(true);
        if (opened) setRevision(n => n + 1);
        opened = true;
      };
      ws.onmessage = msg => {
        if (disposed || socket !== ws || refresh !== undefined) return;
        try {
          if (!statusEvent.test(JSON.parse(msg.data).type)) return;
          refresh = window.setTimeout(() => {
            refresh = undefined;
            setRevision(n => n + 1);
          }, 250);
        } catch { /* 丢弃无效消息 */ }
      };
      ws.onclose = () => {
        if (disposed || socket !== ws) return;
        setWsConnected(false);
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

  return { wsConnected, revision };
}
