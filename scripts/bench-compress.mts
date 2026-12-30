/**
 * 压缩评测台：按"最差位置"评（C6，2026-12-30）。
 *
 * 为什么要按最差位置评：分块压缩时，同一条信息落在块边缘就容易丢，丢失概率随位置周期性波动——
 * 只看平均分，会把"某些位置的信息几乎必丢"平均掉。真实库里模型摘要压缩一次都还没触发过（只有收纳），
 * 所以这把尺子先立起来。
 *
 * 做法：同一条事实埋进转录的 5 个位置，跑同一个压缩函数，逐位置核对召回，输出"位置 × 召回"：
 *   shallow          很靠前（第 2 步）           middle   正中
 *   deep             很靠后（保留段之前两步）      just-before-keep  被摘要的最后一步
 *   just-after-keep  被原样保留的第一步（对照组：必须召回，否则评测台自己有问题）
 *
 * 判定标准（事先定死）：
 *   · 对照组召回率必须 100%，否则这次评测作废；
 *   · 最差位置与平均相差超过 WORST_GAP_THRESHOLD_PT 个百分点 → 值得改压缩的结构，不是"再调调提示词"。
 *
 * 两档：
 *   · 桩档（默认）：摘要器用"分块、每块只留开头"的确定性桩——它本身就带相位敏感性，用来证明评测台量得出位置差异；
 *   · 真实模型档（--live）：摘要器换成真实模型。要凭据（LLM_BASE_URL / LLM_API_KEY / LLM_MODEL）；没给直接拒绝，不悄悄退回桩。
 *
 *   npx tsx scripts/bench-compress.mts            桩档
 *   npx tsx scripts/bench-compress.mts --live     真实模型档（花额度，由维护者决定什么时候跑）
 */
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compressIfNeeded } from '../packages/server/src/kernel/context-window.js';
import type { ChatMessage } from '../packages/server/src/providers/types.js';

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export const PROBE_POSITIONS = ['shallow', 'middle', 'deep', 'just-before-keep', 'just-after-keep'] as const;
export type ProbePosition = typeof PROBE_POSITIONS[number];
export const CONTROL_POSITION: ProbePosition = 'just-after-keep';
/** 埋进转录的那条事实：一个不会在填充文本里碰巧出现的短语 */
export const FACT = '审计口令是紫杉-7391';
/** 最差位置与平均差超过这么多百分点 → 值得改压缩的结构 */
export const WORST_GAP_THRESHOLD_PT = 20;

export interface ProbeOptions { steps: number; keepRecent: number; fillerChars: number }

export const DEFAULT_PROBE: ProbeOptions = { steps: 40, keepRecent: 8, fillerChars: 400 };

/** 消息下标 → 所在步数（下标 0 是 goal；每步两条消息：assistant 在前、tool 结果在后） */
const stepOfIndex = (i: number) => Math.floor((i - 1) / 2);

/**
 * 事实埋在第几步（0 起），追加在那一步的 tool 结果末尾。
 * 保留边界按"消息条数"算（compressIfNeeded 保留最后 keepRecent 条消息，不是 keepRecent 步）——
 * 第一版按步数算，把一步其实会被摘要的内容当成了对照组，真实模型一跑就露馅（REG 无：评测台自己的错，没进产品）。
 */
export function factStepOf(position: ProbePosition, opts: ProbeOptions = DEFAULT_PROBE): number {
  const { steps, keepRecent } = opts;
  const total = 1 + steps * 2;
  const firstKept = total - keepRecent; // 第一条被原样保留的消息下标
  switch (position) {
    case 'shallow': return 1;
    case 'middle': return Math.floor(steps / 2);
    case 'deep': return Math.max(1, stepOfIndex(firstKept) - 2);
    case 'just-before-keep': return stepOfIndex(firstKept - 1); // 最后一条被摘要的消息所在步（事实在它的 tool 结果里）
    case 'just-after-keep': return stepOfIndex(firstKept);       // 第一条被保留的消息所在步（对照组）
  }
}

const filler = (i: number, chars: number) => Array.from({ length: Math.ceil(chars / 12) }, (_, k) => `第${i}步填充${k}`).join(' ').slice(0, chars);

/** 造一份转录：goal + steps 步（assistant 一句话 + tool 一段填充），事实只出现在 factStep 那一步的 tool 结果里 */
export function buildProbeTranscript(position: ProbePosition, opts: ProbeOptions = DEFAULT_PROBE): ChatMessage[] {
  const messages: ChatMessage[] = [{ role: 'user', content: '整理这些材料并给出结论。' }];
  const factStep = factStepOf(position, opts);
  for (let i = 0; i < opts.steps; i++) {
    messages.push({ role: 'assistant', content: `读取第 ${i} 批材料。` });
    messages.push({ role: 'tool', toolCallId: `c${i}`, toolName: 'read_batch', content: filler(i, opts.fillerChars) + (i === factStep ? `\n${FACT}\n` : '') });
  }
  return messages;
}

/**
 * 确定性桩摘要器：把转录按 chunkChars 分块，每块只留开头 keepPerChunk 字符。
 * 落在"块的后半截"的事实就丢了——相位敏感性就是这个意思。
 */
export function chunkTruncateSummarizer(chunkChars = 600, keepPerChunk = 120): (transcript: string) => Promise<string> {
  return async transcript => {
    const out: string[] = [];
    for (let i = 0; i < transcript.length; i += chunkChars) out.push(transcript.slice(i, i + keepPerChunk));
    return `[早期对话摘要]\n${out.join('\n…\n')}\n`;
  };
}

export interface ProbeRow {
  position: ProbePosition;
  step: number;
  /** 重复跑了 repeat 次，召回了 hits 次 */
  hits: number;
  repeat: number;
  /** 每一重复都真的触发了压缩 */
  compressed: boolean;
  /** 最后一次的摘要长度 */
  summaryChars: number;
}
export interface ProbeRun {
  rows: ProbeRow[];
  /** 各位置的召回率（命中次数 / 重复次数） */
  recall: Record<ProbePosition, number>;
  /** 最差位置（并列时取先出现的） */
  worst: ProbePosition;
  worstRecall: number;
  /** 五个位置的召回率平均 */
  averageRecall: number;
  /** 被摘要的四个位置的召回率平均（对照组不参与——它本来就该是 1） */
  summarizedAverage: number;
  repeat: number;
  /** 对照组全部召回、每一重复都触发了压缩：评测本身才作数 */
  valid: boolean;
  /** 最差与平均差多少个百分点 */
  gapPt: number;
  verdict: 'invalid' | 'lossy' | 'structural' | 'ok';
}

/** 被摘要的位置的召回率平均低于它 = 摘要本身在丢内容（与位置无关） */
export const LOSSY_BELOW = 0.5;

export async function runCompressProbe(opts: {
  summarize: (transcript: string) => Promise<string>;
  probe?: ProbeOptions;
  /** 阈值：压到总量超过它就压缩。默认 = 让对照组刚好触发 */
  maxTotalChars?: number;
  /** 每个位置重复几次（真实模型每次给的稿子未必一样；只跑一次分不清"最差位置"和随机波动） */
  repeat?: number;
}): Promise<ProbeRun> {
  const probe = opts.probe ?? DEFAULT_PROBE;
  const maxTotalChars = opts.maxTotalChars ?? probe.steps * probe.fillerChars / 2;
  const repeat = Math.max(1, Math.floor(opts.repeat ?? 1));
  const rows: ProbeRow[] = [];
  for (const position of PROBE_POSITIONS) {
    const transcript = buildProbeTranscript(position, probe);
    let hits = 0;
    let compressed = true;
    let summaryChars = 0;
    for (let k = 0; k < repeat; k++) {
      const r = await compressIfNeeded(transcript, { maxTotalChars, keepRecent: probe.keepRecent, summarize: opts.summarize });
      if (r.compressed && r.messages.some(m => m.content.includes(FACT))) hits++;
      if (!r.compressed) compressed = false;
      summaryChars = r.summary?.length ?? 0;
    }
    rows.push({ position, step: factStepOf(position, probe), hits, repeat, compressed, summaryChars });
  }
  const recall = Object.fromEntries(rows.map(r => [r.position, r.hits / r.repeat])) as ProbeRun['recall'];
  const values = Object.values(recall);
  const worstRecall = Math.min(...values);
  const averageRecall = values.reduce((a, b) => a + b, 0) / values.length;
  const summarized = PROBE_POSITIONS.filter(p => p !== CONTROL_POSITION);
  const summarizedAverage = summarized.reduce((a, p) => a + recall[p], 0) / summarized.length;
  const valid = recall[CONTROL_POSITION] === 1 && rows.every(r => r.compressed);
  const gapPt = Math.round((averageRecall - worstRecall) * 100);
  return {
    rows, recall, worst: PROBE_POSITIONS.find(p => recall[p] === worstRecall)!, worstRecall, averageRecall, summarizedAverage, repeat, valid, gapPt,
    verdict: !valid ? 'invalid'
      : summarizedAverage < LOSSY_BELOW ? 'lossy'
      : gapPt > WORST_GAP_THRESHOLD_PT ? 'structural'
      : 'ok',
  };
}

export function renderProbeReport(run: ProbeRun, label = '桩档'): string {
  const bar = (r: number) => '█'.repeat(Math.round(r * 10)).padEnd(10, '·');
  const lines = [
    `压缩评测 · ${label}：同一条事实埋 5 个位置，每个位置重复 ${run.repeat} 次，看压缩后还在不在`,
    ...run.rows.map(r => `  ${r.position.padEnd(16)} 第 ${String(r.step).padStart(2)} 步  ${bar(run.recall[r.position])} ${r.hits}/${r.repeat}${r.compressed ? '' : '（有没触发压缩的）'}`),
    `平均 ${run.averageRecall.toFixed(2)} · 被摘要的位置 ${run.summarizedAverage.toFixed(2)} · 最差 ${run.worst} ${run.worstRecall.toFixed(2)} · 差 ${run.gapPt} 个百分点（超过 ${WORST_GAP_THRESHOLD_PT} = 值得改结构）`,
    run.verdict === 'invalid' ? '结论：评测作废——对照组没全部召回，或有的重复没触发压缩；先修评测台再看数字。'
      : run.verdict === 'lossy' ? `结论：摘要本身在丢内容（被摘要的位置召回率低于 ${LOSSY_BELOW}）——先看摘要器的指令与输出额度，与位置无关。`
      : run.verdict === 'structural' ? '结论：最差位置与平均差太多，值得改压缩的结构（分块边界 / 保留段），不是再调提示词。'
      : '结论：各位置召回持平，没有"某个位置必丢"的问题。',
    run.repeat < 3 ? '提醒：每个位置只跑了不到 3 次——一处的得失可能只是随机波动，不足以谈"最差位置"。' : '',
  ];
  return lines.filter(Boolean).join('\n');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const live = process.argv.includes('--live');
  const repeatArg = process.argv.indexOf('--repeat');
  const go = async () => {
    if (!live) {
      console.log(renderProbeReport(await runCompressProbe({ summarize: chunkTruncateSummarizer(), repeat: repeatArg >= 0 ? Number(process.argv[repeatArg + 1]) : 1 })));
      return 0;
    }
    const { baseUrl, apiKey, model } = { baseUrl: process.env.LLM_BASE_URL, apiKey: process.env.LLM_API_KEY, model: process.env.LLM_MODEL };
    if (!baseUrl || !apiKey || !model) {
      console.error('真实模型档需要 LLM_BASE_URL / LLM_API_KEY / LLM_MODEL；没给就不跑（不悄悄退回桩）。');
      return 2;
    }
    const { createProvider } = await import('../packages/server/src/providers/index.js');
    const { COMPRESSION_SUMMARY_OPTIONS, COMPRESSION_SUMMARY_SYSTEM } = await import('../packages/server/src/kernel/context-window.js');
    const provider = createProvider({ provider: (process.env.LLM_PROVIDER ?? 'openai-compat') as 'openai-compat' | 'anthropic', baseUrl, apiKey, model, caCert: process.env.LLM_CA_CERT_PEM || null }, { maxRetries: 0, baseDelayMs: 0, maxDelayMs: 0 });
    // 与生产同一个摘要器：同一份指令、同样的输出额度（run-engine.summarizeTranscript）——评测量的才是生产用的。
    // 真实模型档默认每个位置重复 3 次（--repeat N 改）；桩是确定性的，重复没有意义
    const run = await runCompressProbe({
      summarize: async transcript => (await provider.complete({ system: COMPRESSION_SUMMARY_SYSTEM, messages: [{ role: 'user', content: transcript }], ...COMPRESSION_SUMMARY_OPTIONS })).content,
      repeat: repeatArg >= 0 ? Number(process.argv[repeatArg + 1]) : 3,
    });
    // 标签里不写端点地址和模型名：报告会进仓库的证据目录
    console.log(renderProbeReport(run, '真实模型档'));
    for (const row of run.rows) console.log(`  ${row.position.padEnd(16)} 最后一次的摘要 ${row.summaryChars} 字符`);
    return 0;
  };
  go().then(code => process.exit(code), err => { console.error(String(err?.message ?? err)); process.exit(1); });
}
