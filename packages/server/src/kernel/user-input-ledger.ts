/**
 * 运行中用户补充的台账（2026-12-25）
 *
 * 每条补充收下时有编号；"收下了"（run.user_input_received）与"送达模型了"（run.user_input_injected，回执带同一编号）
 * 各记一笔在事件里。收下了却没送达的——任务被取消、失败，或服务重启把内存里的邮箱带走了——要如实列出来：
 * 以前这些话只在内存里，事件里只有字数，事后既查不到用户说了什么、也不知道它没送达。
 *
 * 这里只有两个纯函数：进程里的收尾用 diffUndelivered（台账在内存），服务重启后的收尸用 undeliveredFromEvents（只剩事件可看）。
 */

export interface QueuedInput {
  inputId: string;
  chars: number;
  queuedAt: number;
}

/** 收下的（按顺序）里，没有出现在送达回执里的 */
export function diffUndelivered(received: readonly QueuedInput[], delivered: Iterable<string>): QueuedInput[] {
  const done = new Set(delivered);
  const seen = new Set<string>();
  const out: QueuedInput[] = [];
  for (const r of received) {
    if (done.has(r.inputId) || seen.has(r.inputId)) continue;
    seen.add(r.inputId);
    out.push({ inputId: r.inputId, chars: r.chars, queuedAt: r.queuedAt });
  }
  return out;
}

/** 从一批事件里还原：received 有、injected 没有的。结果里只有编号 / 字数 / 时间，不带正文 */
export function undeliveredFromEvents(events: ReadonlyArray<{ type: string; payload?: unknown }>): QueuedInput[] {
  const received: QueuedInput[] = [];
  const delivered = new Set<string>();
  for (const e of events) {
    const p = (e.payload ?? {}) as Record<string, unknown>;
    if (e.type === 'run.user_input_received') {
      // 这一版之前记的事件没有编号：字数照算，编号记 unknown（不丢）
      received.push({ inputId: typeof p.inputId === 'string' ? p.inputId : 'unknown', chars: Number(p.chars) || 0, queuedAt: Number(p.queuedAt) || 0 });
    } else if (e.type === 'run.user_input_injected' && typeof p.inputId === 'string') {
      delivered.add(p.inputId);
    }
  }
  return diffUndelivered(received, delivered);
}
