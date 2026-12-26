import { describe, it, expect } from 'vitest';
import { diffUndelivered, undeliveredFromEvents } from '../user-input-ledger.js';

/**
 * 运行中补充的台账（2026-12-25）：每条补充有编号；"收下了"和"送达模型了"各记一笔。
 * 收下了却没送达的，任务收尾时、服务重启收尸时都要如实列出来——以前这些话只在内存的邮箱里，进程一重启就没了。
 */

const received = (inputId: string, chars: number, queuedAt = 1000) => ({ type: 'run.user_input_received', payload: { inputId, chars, queuedAt, content: 'x'.repeat(chars) } });
const injected = (inputId: string) => ({ type: 'run.user_input_injected', payload: { to: 'main', chars: 3, inputId } });

describe('diffUndelivered：收下了、却没送达的', () => {
  it('按收下的顺序列出没送达的；送达过的不再列', () => {
    const got = diffUndelivered(
      [{ inputId: 'a', chars: 3, queuedAt: 1 }, { inputId: 'b', chars: 5, queuedAt: 2 }, { inputId: 'c', chars: 7, queuedAt: 3 }],
      ['a', 'c'],
    );
    expect(got).toEqual([{ inputId: 'b', chars: 5, queuedAt: 2 }]);
    expect(diffUndelivered([{ inputId: 'a', chars: 1, queuedAt: 1 }], ['a'])).toEqual([]);
    expect(diffUndelivered([], [])).toEqual([]);
  });

  it('同一个编号收下两次（不该发生）→ 只列一次', () => {
    expect(diffUndelivered([{ inputId: 'a', chars: 1, queuedAt: 1 }, { inputId: 'a', chars: 2, queuedAt: 2 }], [])).toEqual([{ inputId: 'a', chars: 1, queuedAt: 1 }]);
  });
});

describe('undeliveredFromEvents：从事件流里还原（服务重启之后只有事件可看）', () => {
  it('received 里有、injected 里没有的 → 列出来；别的事件不看；结果里只有编号 / 字数 / 时间，不带正文', () => {
    const events = [
      { type: 'run.started', payload: {} },
      received('ui_1', 12, 111),
      { type: 'tool.call_completed', payload: { tool: 'x' } },
      received('ui_2', 34, 222),
      injected('ui_1'),
      received('ui_3', 5, 333),
    ];
    const got = undeliveredFromEvents(events);
    expect(got).toEqual([{ inputId: 'ui_2', chars: 34, queuedAt: 222 }, { inputId: 'ui_3', chars: 5, queuedAt: 333 }]);
    expect(JSON.stringify(got)).not.toContain('xxxxxxxxxxxx');
    expect(undeliveredFromEvents([])).toEqual([]);
    expect(undeliveredFromEvents([received('ui_9', 1, 9), injected('ui_9')])).toEqual([]);
  });

  it('旧事件没有编号（这一版之前记的）→ 字数照算、编号记 unknown，不丢', () => {
    const got = undeliveredFromEvents([{ type: 'run.user_input_received', payload: { chars: 20, queued: 1 } }]);
    expect(got).toEqual([{ inputId: 'unknown', chars: 20, queuedAt: 0 }]);
  });
});
