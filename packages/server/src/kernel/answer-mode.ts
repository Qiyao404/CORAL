/**
 * 回答模式（2026-12-30，用户提出）：同一个问题，有时要"全面调查、基于真实检索、写成文件"，
 * 有时只想"先初步看几眼"。以前只有前一种——想扫一眼规则，也会跑十几分钟、调一堆工具、生成一份文件。
 *
 *  · detailed（默认）：现有标准，一个字不改；
 *  · quick：优先减少工具调用和篇幅——直接凭已有知识给简明答案；只有真不知道、或答案随时间变化时才查（一两次）。
 *    运行时配合三件事：不给派工类工具（不派子代理、不开团队）、步数封顶（和用户预算取小）、不提供"先汇报阶段性结论"。
 *
 * 模式记进 run.created 事件（answerMode: 'quick'），界面据此标出来；从事件能重建（规矩第 12 条）。
 * 这里的函数都是纯函数；写进系统提示的那一段不含任何具体答案的示例。
 */

export type AnswerMode = 'quick' | 'detailed';

/** 快速模式的步数上限（与用户设的预算取小） */
export const QUICK_MAX_STEPS = 6;
/** 快速模式不提供给模型的工具：派子代理、团队协作那一组（读类、检索类工具照常给——真需要查的时候还能查） */
export const QUICK_MODE_HIDDEN_TOOLS = /^(agent_spawn|team_)/;
/** 写进系统提示的那一段（放在最后，离"怎么回答"最近） */
export const QUICK_MODE_INSTRUCTION = [
  'ANSWER MODE: QUICK.',
  'The user wants a brief orientation, not a deep dive: answer directly and concisely from what you already know — the key points in a few short paragraphs or a short list; do not write files, do not spawn sub-agents, do not use a task board.',
  'Call a tool only when you genuinely do not know, or when the answer changes over time (current prices, versions, recent events); then at most one or two lookups before answering.',
  'Do not end by proposing further work. If something important is uncertain, say so in one sentence.',
].join(' ');

/** 入参 → 模式：缺省 / 'detailed' → detailed；'quick' → quick；别的值 → 抛错（不猜） */
export function normalizeAnswerMode(value: unknown): AnswerMode {
  if (value === undefined || value === null || value === '' || value === 'detailed') return 'detailed';
  if (value === 'quick') return 'quick';
  throw new Error('answerMode 只能是 quick 或 detailed');
}

/** 快速模式：把派工类工具从清单里拿掉 */
export function applyAnswerModeTools<T extends { name: string }>(tools: T[], mode: AnswerMode): T[] {
  return mode === 'quick' ? tools.filter(t => !QUICK_MODE_HIDDEN_TOOLS.test(t.name)) : tools;
}

/** 快速模式：步数上限与用户预算取小 */
export function applyAnswerModeMaxSteps(mode: AnswerMode, maxSteps: number): number {
  return mode === 'quick' ? Math.min(maxSteps, QUICK_MAX_STEPS) : maxSteps;
}

/** 快速模式：系统提示追加那一段指令（放在调用方已有内容的最后） */
export function answerModeExtraSystem(mode: AnswerMode, extraSystem: string | undefined): string | undefined {
  if (mode !== 'quick') return extraSystem;
  return [extraSystem, QUICK_MODE_INSTRUCTION].filter(Boolean).join('\n\n');
}
