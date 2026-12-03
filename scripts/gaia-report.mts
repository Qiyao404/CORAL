/**
 * GAIA 评测报告（scripts/gaia-report.mts）— 纯函数：不联网、不读环境、不跑评测。
 *
 * 口径：accuracy 以**全部抽样题**为分母，未正常完成（超时 / 出错）计为未答对——与 README 的写法一致。
 *      另给"仅正常完成"的参考值。分层统计同样把未完成的题算进分母。
 * 版本 / 预算 / 限时由调用方传入（此前评测脚本把它们写死在报告头里，报告与实际运行对不上）。
 * 逐题内容（预测与标准答案）默认不进报告，只有明确要求 details 时才给。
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

const cell = (v: unknown): string => String(v ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').slice(0, 120);

export function formatGaiaReport(
  s: GaiaSummary,
  meta: { generatedAt: string; scope: string; runConfig: string; source: string; details?: GaiaRow[] },
): string {
  const statusLine = Object.entries(s.statuses).sort().map(([k, v]) => `${k} ${v}`).join('、');
  const levels = Object.keys(s.byLevel).sort().map((lv) => `- Level ${lv}：${s.byLevel[lv].c}/${s.byLevel[lv].n}（${pct1(s.byLevel[lv].c, s.byLevel[lv].n)}%）`).join('\n');
  const details = meta.details && meta.details.length > 0
    ? [
        '| 题 | 层 | 状态 | 答对 | 预测 | 标准答案 |',
        '|---|---|---|---|---|---|',
        ...meta.details.map((r) => `| ${cell(r.taskId)} | L${cell(r.level)} | ${cell(r.finalStatus)} | ${r.correct ? '是' : '否'} | ${cell(r.extracted)} | ${cell(r.gold)} |`),
      ].join('\n')
    : '逐题记录未随本报告发布。';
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

### 逐题记录
${details}

### 复现
跑评测：\`HF_TOKEN=<token> npx tsx scripts/gaia-eval.mts --n 30\`（断点续跑：data/gaia-results.json）
只重新生成报告、不跑评测：\`npx tsx scripts/gaia-eval.mts --report-only <结果文件> [--with-details] [--run-config "<运行配置说明>"]\`
`;
}
