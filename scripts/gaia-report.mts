/**
 * GAIA 评测报告（scripts/gaia-report.mts）— 纯函数：不联网、不读环境、不跑评测。
 *
 * 口径：accuracy 以**全部抽样题**为分母，未正常完成（超时 / 出错）计为未答对——与 README 的写法一致。
 *      另给"仅正常完成"的参考值。分层统计同样把未完成的题算进分母。
 * 版本 / 预算 / 限时由调用方传入（此前评测脚本把它们写死在报告头里，报告与实际运行对不上）。
 *
 * 逐题记录分两档，边界是硬的：
 *  · verdicts —— 可随仓库发布：只有题号、层级、完成状态、是否答对（toVerdicts 按白名单取字段）
 *  · details  —— 含题面、模型预测、标准答案：只进本地私有的 data/gaia-report-latest.md，
 *                公开报告（docs/GAIA.md）拒绝这一档（parsePublicReportArgs），写盘前再查一遍（leaksPrivateContent）
 */

export interface GaiaRow {
  taskId: string;
  level: string;
  finalStatus: string;
  correct: boolean;
  extracted?: string;
  gold?: string;
  error?: string;
  question?: string;
  /** 这一题是用哪份模型配置跑的（E4；--profile 的编号，缺省 = 当时的 active 配置）。老版本的结果行没有 */
  profile?: string;
  /** 提示词模板的指纹（E4）：模板改了，旧结果就不可比 */
  promptHash?: string;
}

/** 本批评测的配置指纹（E4）：结果行带上它，续跑时才知道旧行是不是"同一种跑法" */
export interface GaiaRunConfig {
  profile: string;
  promptHash: string;
}

/**
 * 续跑判定（E4，2026-12-30，输入指纹）：断点续跑只看"这题做完了"是不够的——
 * 中途换了模型、改了提示词，旧结果和新结果就不是一回事。这里把规则说死：
 *  · 没有旧结果 → 跑；
 *  · 旧结果带指纹、且与本批一致 → 跳过（断点续跑的本意）；
 *  · 旧结果与本批不一致（换了模型 / 改了提示词），或是指纹缺失的老行 → 默认重滚；--allow-mixed 才沿用，并在报告里声明。
 */
export function shouldReroll(
  existing: GaiaRow | undefined,
  current: GaiaRunConfig,
  opts: { allowMixed: boolean },
): { reroll: boolean; reason: string } {
  if (!existing || existing.finalStatus !== 'completed') return { reroll: true, reason: '还没有结果' };
  const legacy = existing.profile === undefined || existing.promptHash === undefined;
  const same = !legacy && existing.profile === current.profile && existing.promptHash === current.promptHash;
  if (same) return { reroll: false, reason: '同一种跑法，沿用旧结果' };
  if (opts.allowMixed) return { reroll: false, reason: legacy ? '旧结果没有配置指纹，按 --allow-mixed 沿用' : '配置不同，按 --allow-mixed 沿用' };
  return { reroll: true, reason: legacy ? '旧结果没有配置指纹（来历不明），重滚' : '配置不同（换了模型或改了提示词），重滚' };
}

/**
 * 报告自动附的警告（E4："自己产数字的系统最容易被自己的数字骗"）。
 * 不等人事后想起来：每条报告都把"这份数字哪里不可信"写出来。返回空数组 = 没有要提醒的。
 *  · 每题只跑一次（k=1）：分数带随机波动，两个版本差一两题说明不了什么；
 *  · 样本量小（< 30 题）：差值在噪声底内；
 *  · 未完成占比高（≥ 20%）：准确率被低估，先看超时 / 出错；
 *  · 结果文件里混了多种模型 / 提示词配置（给了逐题记录时才能看出来）；
 *  · 有结果行没有配置指纹（老版本的记录）。
 */
export const GAIA_SMALL_SAMPLE = 30;
export const GAIA_NOT_COMPLETED_WARN = 0.2;

export function gaiaWarnings(s: GaiaSummary, rows?: GaiaRow[]): string[] {
  const out: string[] = [];
  if (s.total > 0) out.push(`每题只跑了一次（k=1）：分数带随机波动，两个版本差一两题说明不了什么。`);
  if (s.total > 0 && s.total < GAIA_SMALL_SAMPLE) out.push(`样本量小（${s.total} 题，少于 ${GAIA_SMALL_SAMPLE}）：差值在噪声底内，不足以区分两个版本。`);
  if (s.total > 0 && s.notCompleted / s.total >= GAIA_NOT_COMPLETED_WARN) {
    out.push(`未完成的题占 ${pct1(s.notCompleted, s.total)}%（${s.notCompleted}/${s.total}）：准确率被低估，先看超时 / 出错的原因。`);
  }
  if (rows && rows.length > 0) {
    const combos = new Map<string, number>();
    let legacy = 0;
    for (const r of rows) {
      if (r.profile === undefined || r.promptHash === undefined) { legacy++; continue; }
      const key = `${r.profile} · ${String(r.promptHash).slice(0, 8)}`;
      combos.set(key, (combos.get(key) ?? 0) + 1);
    }
    if (combos.size > 1) {
      out.push(`结果文件里混了 ${combos.size} 种模型 / 提示词配置：${[...combos].sort().map(([k, n]) => `${k}（${n} 题）`).join('；')}。不同配置的题不可比，合计分只是掺在一起的平均。`);
    }
    if (legacy > 0) out.push(`有 ${legacy} 题的结果没有配置指纹（老版本的记录）：无法确认它们和其余的题是同一种跑法。`);
  }
  return out;
}

/** 可随仓库发布的逐题记录 */
export interface GaiaVerdict {
  taskId: string;
  level: string;
  finalStatus: string;
  correct: boolean;
}

/** 受控对比（两组版本各跑一遍同样的题）的可发布逐题记录；a / b 为两组各自的每题结果 */
export interface GaiaComparisonArm {
  correct: boolean;
  finalStatus: string;
  steps?: number;
  seconds: number;
  tokens: number;
}
export interface GaiaComparisonRow {
  taskId: string;
  level: string;
  model: string;
  a: GaiaComparisonArm;
  b: GaiaComparisonArm;
}
export interface GaiaComparison {
  /** 两组的名字（如版本号） */
  armA: string;
  armB: string;
  rows: GaiaComparisonRow[];
  /** 写在逐题表前面的一句说明（如哪些题是重跑后的记录） */
  note?: string;
}

export interface GaiaSummary {
  /** 全部抽样题数 */
  total: number;
  completed: number;
  notCompleted: number;
  correct: number;
  /** 答对 / 全部抽样题 */
  accuracy: number;
  /** 答对 / 正常完成的题（参考值） */
  completedAccuracy: number;
  byLevel: Record<string, { n: number; c: number }>;
  statuses: Record<string, number>;
}

const pct1 = (a: number, b: number): string => (b > 0 ? ((a / b) * 100).toFixed(1) : '0.0');

export function summarizeGaia(rows: GaiaRow[]): GaiaSummary {
  const s: GaiaSummary = { total: rows.length, completed: 0, notCompleted: 0, correct: 0, accuracy: 0, completedAccuracy: 0, byLevel: {}, statuses: {} };
  for (const r of rows) {
    const lv = String(r.level ?? '?');
    s.byLevel[lv] = s.byLevel[lv] ?? { n: 0, c: 0 };
    s.byLevel[lv].n++;
    s.statuses[String(r.finalStatus ?? 'unknown')] = (s.statuses[String(r.finalStatus ?? 'unknown')] ?? 0) + 1;
    if (r.finalStatus === 'completed') s.completed++; else s.notCompleted++;
    if (r.correct) { s.correct++; s.byLevel[lv].c++; }
  }
  s.accuracy = s.total > 0 ? s.correct / s.total : 0;
  s.completedAccuracy = s.completed > 0 ? s.correct / s.completed : 0;
  return s;
}

/** 按白名单取字段：题面、模型预测、标准答案、报错信息都不带走 */
export function toVerdicts(rows: GaiaRow[]): GaiaVerdict[] {
  return rows.map(r => ({
    taskId: String(r.taskId ?? ''),
    level: String(r.level ?? ''),
    finalStatus: String(r.finalStatus ?? ''),
    correct: Boolean(r.correct),
  }));
}

/**
 * 公开报告的参数校验。带答案的逐题内容（--with-details）不允许进公开文档；
 * 可发布的是 --with-verdicts（只含对错）。返回给调用方的错误文案直接面向命令行使用者。
 */
export function parsePublicReportArgs(args: string[]):
  | { ok: true; withVerdicts: boolean; comparisonFile?: string }
  | { ok: false; error: string } {
  if (args.includes('--with-details')) {
    return {
      ok: false,
      error: '公开报告（docs/GAIA.md）不收录题面、模型预测与标准答案。要逐题记录请改用 --with-verdicts（只有题号 / 层级 / 完成状态 / 是否答对）；含答案的逐题表只写进本地的 data/gaia-report-latest.md。',
    };
  }
  const i = args.indexOf('--comparison');
  const comparisonFile = i >= 0 ? args[i + 1] : undefined;
  if (i >= 0 && (!comparisonFile || comparisonFile.startsWith('--'))) {
    return { ok: false, error: '--comparison 后面要跟一个文件路径（受控对比的可发布逐题记录，JSON）' };
  }
  return { ok: true, withVerdicts: args.includes('--with-verdicts'), comparisonFile };
}

/** 私有内容的字段名（用于报错时指明是哪一种） */
const PRIVATE_FIELDS: Array<{ key: 'question' | 'gold' | 'extracted'; label: string }> = [
  { key: 'question', label: '题面' },
  { key: 'gold', label: '标准答案' },
  { key: 'extracted', label: '模型预测' },
];

/**
 * 写盘前的结构性保险：公开报告的正文里不能出现任何一题的题面、标准答案或模型预测。
 * 过短的值（不足 8 个字符，如 "2"、"b, e"）无法做子串判断，跳过——它们靠上面的白名单保证不进报告。
 * 返回第一处泄漏的说明；没有则返回 null。
 */
export function leaksPrivateContent(report: string, rows: GaiaRow[]): string | null {
  for (const r of rows) {
    for (const { key, label } of PRIVATE_FIELDS) {
      const v = String((r as any)[key] ?? '').trim();
      if (v.length >= 8 && report.includes(v)) return `${label}（题 ${r.taskId}）`;
    }
  }
  return null;
}

const cell = (v: unknown): string => String(v ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').slice(0, 120);

/** 本地私有报告用的逐题表（含预测与标准答案）—— 不进公开文档 */
const detailsTable = (rows: GaiaRow[]): string => [
  '| 题 | 层 | 状态 | 答对 | 预测 | 标准答案 |',
  '|---|---|---|---|---|---|',
  ...rows.map(r => `| ${cell(r.taskId)} | L${cell(r.level)} | ${cell(r.finalStatus)} | ${r.correct ? '是' : '否'} | ${cell(r.extracted)} | ${cell(r.gold)} |`),
].join('\n');

/** 可发布的逐题表：只有题号、层级、完成状态、是否答对 */
const verdictTable = (rows: GaiaVerdict[]): string => [
  '| 题 | 层 | 状态 | 答对 |',
  '|---|---|---|---|',
  ...rows.map(r => `| ${cell(r.taskId)} | L${cell(r.level)} | ${cell(r.finalStatus)} | ${r.correct ? '是' : '否'} |`),
].join('\n');

const armCell = (arm: GaiaComparisonArm): string =>
  `${arm.correct ? '✓' : '✗'}${arm.finalStatus === 'completed' ? '' : `（${cell(arm.finalStatus)}）`}`;

/** 受控对比的逐题表：每格为"甲组 / 乙组" */
const comparisonTable = (c: GaiaComparison): string => {
  const total = (pick: (r: GaiaComparisonRow) => GaiaComparisonArm) => c.rows.reduce((n, r) => n + pick(r).tokens, 0);
  const wins = (pick: (r: GaiaComparisonRow) => GaiaComparisonArm) => c.rows.filter(r => pick(r).correct).length;
  const timeouts = (pick: (r: GaiaComparisonRow) => GaiaComparisonArm) => c.rows.filter(r => pick(r).finalStatus !== 'completed').length;
  const sameModel = c.rows.filter(r => r.model === c.rows[0].model);
  const k = (n: number): string => String(Math.round(n / 1000));
  const m = (n: number): string => (n / 1e6).toFixed(1);
  return [
    `| 题 | 层 | 模型 | 答对（${c.armA} / ${c.armB}） | 步数 | 耗时（秒） | token（千） |`,
    '|---|---|---|---|---|---|---|',
    ...c.rows.map(r => `| ${cell(r.taskId)} | L${cell(r.level)} | ${cell(r.model)} | ${armCell(r.a)} / ${armCell(r.b)} | ${r.a.steps ?? '—'} / ${r.b.steps ?? '—'} | ${r.a.seconds} / ${r.b.seconds} | ${k(r.a.tokens)} / ${k(r.b.tokens)} |`),
    '',
    `合计 ${c.rows.length} 对：${c.armA} 答对 ${wins(r => r.a)}，${c.armB} 答对 ${wins(r => r.b)}；未正常完成 ${timeouts(r => r.a)} / ${timeouts(r => r.b)}。` +
      (sameModel.length === c.rows.length
        ? `总 token ${m(total(r => r.a))}M / ${m(total(r => r.b))}M。`
        : `其中 ${sameModel.length} 对两组全程使用同一模型（${c.rows[0].model}）：答对 ${sameModel.filter(r => r.a.correct).length} / ${sameModel.filter(r => r.b.correct).length}，总 token ${m(sameModel.reduce((n, r) => n + r.a.tokens, 0))}M / ${m(sameModel.reduce((n, r) => n + r.b.tokens, 0))}M；其余 ${c.rows.length - sameModel.length} 对两组同时改用另一模型。`),
  ].join('\n');
};

export function formatGaiaReport(
  s: GaiaSummary,
  meta: {
    generatedAt: string;
    scope: string;
    runConfig: string;
    source: string;
    /** 含答案的逐题表 — 只给本地私有报告用 */
    details?: GaiaRow[];
    /** 可发布的逐题记录（只有对错） */
    verdicts?: GaiaVerdict[];
    /** 受控对比的可发布逐题记录 */
    comparison?: GaiaComparison;
  },
): string {
  const statusLine = Object.entries(s.statuses).sort().map(([k, v]) => `${k} ${v}`).join('、');
  const levels = Object.keys(s.byLevel).sort().map((lv) => `- Level ${lv}：${s.byLevel[lv].c}/${s.byLevel[lv].n}（${pct1(s.byLevel[lv].c, s.byLevel[lv].n)}%）`).join('\n');
  const perTask = meta.details && meta.details.length > 0
    ? detailsTable(meta.details)
    : meta.verdicts && meta.verdicts.length > 0
      ? verdictTable(meta.verdicts)
      : '逐题记录未随本报告发布。';
  const comparison = meta.comparison && meta.comparison.rows.length > 0
    ? `\n### 受控对比逐题记录（${meta.comparison.armB} 相对 ${meta.comparison.armA}）\n每格为"${meta.comparison.armA} / ${meta.comparison.armB}"。✓ = 答对，✗ = 答错；未正常完成（超时 / 出错）计为未答对。${meta.comparison.note ? `\n${meta.comparison.note}` : ''}\n\n${comparisonTable(meta.comparison)}\n`
    : '';
  // 警告（E4）：这份数字哪里不可信，写在报告里而不是等人事后想起来。混配置只在这份报告带着逐题记录时才看得出
  const warnings = gaiaWarnings(s, meta.details);
  const warningBlock = warnings.length > 0 ? `## 警告\n\n${warnings.map(w => `- ${w}`).join('\n')}\n\n` : '';
  return `# GAIA × CORAL 评测报告

> 生成于 ${meta.generatedAt} · 官方 GAIA benchmark validation split（gaia-benchmark/GAIA）
> 任务范围：${meta.scope}
> 运行配置：${meta.runConfig}
> 评分：官方 normalization（lowercase/去冠词/去标点/空白归一/数值等价）后 exact match — 确定性评分，无 judge 模型
> 结果来源：${meta.source}

## 总分（accuracy）：**${pct1(s.correct, s.total)}%**（${s.total} 题，答对 ${s.correct} 题）

口径：以全部抽样题为分母，未正常完成（超时 / 出错）计为未答对。本次 ${s.total} 题中正常完成 ${s.completed} 题、未完成 ${s.notCompleted} 题（${statusLine}）。仅按正常完成的题计为 ${s.correct}/${s.completed} = ${pct1(s.correct, s.completed)}%。

### 分层
${levels}

${warningBlock}### 逐题记录
${perTask}
${comparison}
### 复现
跑评测：\`HF_TOKEN=<token> npx tsx scripts/gaia-eval.mts --n 30\`（断点续跑：data/gaia-results.json；结果行带配置指纹，换了模型 / 改了提示词的旧结果默认重滚，\`--allow-mixed\` 才沿用）
只重新生成报告、不跑评测：\`npx tsx scripts/gaia-eval.mts --report-only <结果文件> [--with-verdicts] [--comparison <对比逐题记录.json>] [--run-config "<运行配置说明>"]\`（公开报告只收录题号 / 层级 / 完成状态 / 是否答对；题面、模型预测与标准答案不随仓库发布）
`;
}
