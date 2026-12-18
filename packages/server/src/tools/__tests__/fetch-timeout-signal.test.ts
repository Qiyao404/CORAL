import { describe, it, expect, afterEach, vi } from 'vitest';
import { getEventListeners } from 'node:events';
import { httpFetchTool, withTimeout } from '../builtin/http.js';
import { makeToolContext } from '../types.js';

/**
 * 抓取工具的超时信号（2026-12-18）：
 * 原先写的是 AbortSignal.any([外部信号, AbortSignal.timeout(ms)])。现在自己拿定时器，三条在哪个 Node 版本上
 * 都不靠运气：到期必须触发、外部取消必须跟上、用完必须不留东西。
 * 起因：推送 v2.8.4 之后，CI 的 Node 20 作业里"超时"那条用例超时了（其余三个作业都过）。
 * 在本机用同一版 Node 20 没能复现，真正的原因没有确认；能确定的是——
 * 那条用例依赖真实的一秒钟，而内置的超时信号测试拨不动。现在信号是自己拿的定时器，测试可以用假时钟精确拨到点。
 */

afterEach(() => {
  (globalThis as any).fetch = (globalThis as any).__realFetch ?? (globalThis as any).fetch;
  vi.useRealTimers();
});

const listenersOn = (signal: AbortSignal) => getEventListeners(signal, 'abort').length;

describe('withTimeout：一次抓取的超时信号', () => {
  it('到了时间 → 以 TimeoutError 触发（名称要对得上，工具靠它区分"超时"和别的失败）', () => {
    vi.useFakeTimers();
    const g = withTimeout(undefined, 1000);
    vi.advanceTimersByTime(999);
    expect(g.signal.aborted).toBe(false);
    vi.advanceTimersByTime(1);
    expect(g.signal.aborted).toBe(true);
    expect((g.signal.reason as Error).name).toBe('TimeoutError');
    g.dispose();
  });

  it('外部先取消 → 立刻跟着取消，原因沿用外部的', () => {
    vi.useFakeTimers();
    const outer = new AbortController();
    const g = withTimeout(outer.signal, 60_000);
    const why = new Error('用户取消');
    outer.abort(why);
    expect(g.signal.aborted).toBe(true);
    expect(g.signal.reason).toBe(why);
    g.dispose();
  });

  it('外部早已取消 → 一开始就是已取消（请求根本不该发出去）', () => {
    const outer = new AbortController();
    outer.abort();
    const g = withTimeout(outer.signal, 1000);
    expect(g.signal.aborted).toBe(true);
    g.dispose();
  });

  it('用完 dispose：定时器清掉（之后不会再触发）、外部信号上的监听拆干净', () => {
    vi.useFakeTimers();
    const outer = new AbortController();
    const before = listenersOn(outer.signal);
    const g = withTimeout(outer.signal, 1000);
    expect(listenersOn(outer.signal)).toBe(before + 1); // 前提：进行中确实挂着一条监听
    g.dispose();
    expect(listenersOn(outer.signal)).toBe(before);
    vi.advanceTimersByTime(5000);
    expect(g.signal.aborted).toBe(false);
    outer.abort();
    expect(g.signal.aborted).toBe(false);
  });
});

describe('http_fetch 用完信号之后不留东西', () => {
  it('超时结束的那次抓取：运行的外部信号上不残留监听（每次抓取都挂一条不拆，跑长了就会堆满）', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    (globalThis as any).__realFetch = (globalThis as any).__realFetch ?? (globalThis as any).fetch;
    (globalThis as any).fetch = (_url: string, init: any) => new Promise((_res, rej) => {
      init.signal?.addEventListener('abort', () => {
        const e = new Error('timeout');
        e.name = 'TimeoutError';
        rej(e);
      });
    });
    const c = new AbortController();
    const ctx = makeToolContext({ signal: c.signal });
    const before = listenersOn(c.signal);
    const pending = httpFetchTool.invoke({ url: 'https://slow.example.com', timeout_ms: 1000 }, ctx);
    await vi.advanceTimersByTimeAsync(1000);
    const r = await pending;
    expect(r.error?.code).toBe('HTTP_TIMEOUT'); // 前提：这次确实是因为超时结束的
    expect(listenersOn(c.signal)).toBe(before);
  });
});
