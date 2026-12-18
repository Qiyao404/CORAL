/**
 * 时间提醒（2026-12-17）：让模型知道"现在几点、这个任务跑了多久"。
 *
 * 此前系统提示里没有日期——模型不知道今天几号，也判断不了一个长任务已经进行了多久。
 *
 * 为什么是一条款追加入历史的注记，而不是写进系统提示：
 * 系统提示是前缀缓存的开头，日期一变整段缓存作废；注记追加在消息末尾，前面的缓存照用。
 * 代价是每次注入约 40 个 token，所以不每步都给：满 10 分钟或跨了一天再刷新一条。
 *
 * 进模型的东西必须能从检查点 / 事件重建：注记在消息历史里（随检查点落库），另发一条
 * loop.time_context 事件留痕。
 *
 * 由 run-engine 在装配时开启；纯内核缺省不开（历史消息序列不变，既有测试不受影响）。
 * 跨天按给定时区算（缺省本机时区）：23:58 开工、00:01 那一步再提醒一次，模型才知道换了一天。
 */

export const TIME_CONTEXT_MIN_INTERVAL_MS = 10 * 60_000;
export const TIME_CONTEXT_PREFIX = '[system] Time context';

/** 本机时区（IANA 名）；取不到时退回 UTC */
export function localTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23', weekday: 'long',
    });
    formatters.set(timeZone, f);
  }
  return f;
}

interface ZonedParts { date: string; time: string; weekday: string; dayKey: string }

/** 某一时刻在给定时区的日期 / 时间 / 星期；时区名不合法时退回 UTC（不让一条提醒把任务搞挂） */
function zonedParts(now: Date, timeZone: string): ZonedParts {
  let parts: Record<string, string> = {};
  try {
    for (const p of formatter(timeZone).formatToParts(now)) parts[p.type] = p.value;
  } catch {
    parts = {};
    for (const p of formatter('UTC').formatToParts(now)) parts[p.type] = p.value;
  }
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    time: `${parts.hour}:${parts.minute}`,
    weekday: parts.weekday,
    dayKey: `${parts.year}-${parts.month}-${parts.day}`,
  };
}

/** 给模型的注记：现在是几号几点（星期、时区）；跑了一阵之后带上过去的分钟数 */
export function timeContextNote(now: Date, startedAt: Date, timeZone: string): string {
  const p = zonedParts(now, timeZone);
  const minutes = Math.floor((now.getTime() - startedAt.getTime()) / 60_000);
  const elapsed = minutes >= 1 ? `; ${minutes} minute${minutes === 1 ? ' has' : 's have'} elapsed since this task started` : '';
  return `${TIME_CONTEXT_PREFIX}: it is now ${p.date} ${p.time} (${p.weekday}, timezone ${timeZone})${elapsed}.`;
}

/** 是否该刷新一条：距上一条满 10 分钟，或者（按给定时区）已经跨了一天 */
export function shouldRefreshTimeContext(lastAt: Date, now: Date, timeZone: string): boolean {
  if (now.getTime() - lastAt.getTime() >= TIME_CONTEXT_MIN_INTERVAL_MS) return true;
  return zonedParts(lastAt, timeZone).dayKey !== zonedParts(now, timeZone).dayKey;
}
