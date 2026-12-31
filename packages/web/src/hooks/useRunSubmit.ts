import { useRef } from 'react';

// 局域网 HTTP 页面也能用 getRandomValues，不能依赖仅安全上下文可用的 randomUUID。
export function newClientId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
}

/** 每个会话只记住尚未确认的一次发送。收到回执后，即使再发相同的文字也算新任务。 */
export function useRunSubmit<T extends { goal: string }, R>(send: (input: T) => Promise<R>) {
  const pending = useRef(new Map<string, { body: string; key: string; sending?: Promise<R> }>());
  return async (input: T, scope: string) => {
    const body = JSON.stringify(input);
    let job = pending.current.get(scope);
    if (job?.body !== body) {
      job = { body, key: newClientId() };
      pending.current.set(scope, job);
    }
    if (job.sending) return job.sending;
    try {
      job.sending = send({ ...input, requestKey: job.key });
      const result = await job.sending;
      if (pending.current.get(scope) === job) pending.current.delete(scope);
      return result;
    } finally { job.sending = undefined; }
  };
}
