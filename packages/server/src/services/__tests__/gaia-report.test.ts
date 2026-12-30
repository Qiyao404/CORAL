import { describe, it, expect } from 'vitest';
import {
  summarizeGaia, formatGaiaReport, toVerdicts, parsePublicReportArgs, leaksPrivateContent, shouldReroll, gaiaWarnings,
  type GaiaComparison, type GaiaRow, type GaiaRunConfig,
} from '../../../../../scripts/gaia-report.mts';

/**
 * GAIA 评测报告的口径（2026-12-03）。
 *
 * 病根：评测脚本报出来的数字和 README 对不上——① 报告只以"正常完成"的题为分母，README 以全部抽样题为分母；
 * ② 报告头里的版本号、单题限时是写死的字符串；③ 报告只能跟着评测跑，跑 30 题也会覆盖公开的 docs/GAIA.md。
 * 修法：出报告做成纯函数（本文件测的就是它），分母 = 全部抽样题（未完成计为未答对），配置由调用方传入。
 */

const row = (level: string, i: number, finalStatus: string, correct: boolean) => ({
  taskId: `task-${level}-${String(i).padStart(3, '0')}`,
  level,
  finalStatus,
  correct,
  extracted: correct ? 'the-right-answer' : 'wrong-pred',
  gold: 'gold-answer',
  question: '题面',
});

/** 仿照已发布口径的形状：85 题，L1 41（4 道未答对，其中 1 道超时）/ L2 26（1 道未答对）/ L3 18（6 道未答对，其中 2 道超时） */
function fixture() {
  const out: ReturnType<typeof row>[] = [];
  for (let i = 0; i < 37; i++) out.push(row('1', i, 'completed', true));
  for (let i = 37; i < 40; i++) out.push(row('1', i, 'completed', false));
  out.push(row('1', 40, 'timeout', false));
  for (let i = 0; i < 25; i++) out.push(row('2', i, 'completed', true));
  out.push(row('2', 25, 'completed', false));
  for (let i = 0; i < 12; i++) out.push(row('3', i, 'completed', true));
  for (let i = 12; i < 16; i++) out.push(row('3', i, 'completed', false));
  out.push(row('3', 16, 'timeout', false), row('3', 17, 'timeout', false));
  return out;
}

const meta = { generatedAt: '2026-12-03T00:00:00.000Z', scope: 'text-only 题（无附件）· 结果文件快照 85 题', runConfig: 'CORAL v9.9.9 · 单题限时 25 分钟', source: 'data/某份快照.json' };

describe('summarizeGaia：分母是全部抽样题', () => {
  it('未正常完成（超时 / 出错）计为未答对；分层统计同样把它们算进分母', () => {
    const s = summarizeGaia(fixture());
    expect(s.total).toBe(85);
    expect(s.correct).toBe(74);
    expect(s.accuracy).toBeCloseTo(74 / 85, 6);
    expect(s.completed).toBe(82);
    expect(s.notCompleted).toBe(3);
    expect(s.byLevel['1']).toEqual({ n: 41, c: 37 });
    expect(s.byLevel['2']).toEqual({ n: 26, c: 25 });
    expect(s.byLevel['3']).toEqual({ n: 18, c: 12 });
    expect(s.statuses).toEqual({ completed: 82, timeout: 3 });
  });

  it('另给"仅正常完成"的参考值', () => {
    expect(summarizeGaia(fixture()).completedAccuracy).toBeCloseTo(74 / 82, 6);
  });

  it('没有记录时不除零', () => {
    const s = summarizeGaia([]);
    expect(s.total).toBe(0);
    expect(s.accuracy).toBe(0);
    expect(s.completedAccuracy).toBe(0);
  });
});

describe('formatGaiaReport：和 README 同一个口径', () => {
  it('总分与分层都保留一位小数，和 README 的写法一致', () => {
    const text = formatGaiaReport(summarizeGaia(fixture()), meta);
    expect(text).toContain('**87.1%**（85 题，答对 74 题）');
    expect(text).toContain('Level 1：37/41（90.2%）');
    expect(text).toContain('Level 2：25/26（96.2%）');
    expect(text).toContain('Level 3：12/18（66.7%）');
    expect(text).toContain('正常完成 82 题');
    expect(text).toContain('timeout 3');
    expect(text).toContain('74/82 = 90.2%');
  });

  it('默认不带逐题内容：预测与标准答案都不出现', () => {
    const text = formatGaiaReport(summarizeGaia(fixture()), meta);
    expect(text).not.toContain('wrong-pred');
    expect(text).not.toContain('gold-answer');
    expect(text).not.toContain('the-right-answer');
  });

  it('带 --with-details 时才给出逐题表', () => {
    const text = formatGaiaReport(summarizeGaia(fixture()), { ...meta, details: fixture() });
    expect(text).toContain('wrong-pred');
    expect(text).toContain('gold-answer');
  });

  it('版本与限时来自调用方，报告里不再有写死的旧版本号', () => {
    const text = formatGaiaReport(summarizeGaia(fixture()), meta);
    expect(text).toContain('CORAL v9.9.9 · 单题限时 25 分钟');
    expect(text).not.toContain('v2.2.0');
    expect(text).toContain('只重新生成报告');
  });
});

/**
 * 逐题记录的发布边界（2026-12-04）。
 * 可随仓库发布的只有"题号 / 层级 / 完成状态 / 是否答对"；题面、模型预测、标准答案不进公开文档。
 * 此前 --report-only 带 --with-details 会把预测与标准答案两列直接写进 docs/GAIA.md。
 */
describe('逐题记录：可发布的一档只有对错', () => {
  const rows = fixture();

  it('toVerdicts 按白名单取字段：题面 / 预测 / 标准答案都不带走', () => {
    const verdicts = toVerdicts([{ ...rows[0], error: 'some-private-error-text' }]);
    expect(Object.keys(verdicts[0]).sort()).toEqual(['correct', 'finalStatus', 'level', 'taskId']);
    expect(JSON.stringify(verdicts)).not.toMatch(/wrong-pred|gold-answer|the-right-answer|题面|some-private-error-text/);
    expect(verdicts[0]).toEqual({ taskId: rows[0].taskId, level: '1', finalStatus: 'completed', correct: true });
  });

  it('带 verdicts 的报告：逐题表只有题号 / 层 / 状态 / 答对四列，不含任何私有内容', () => {
    const text = formatGaiaReport(summarizeGaia(rows), { ...meta, verdicts: toVerdicts(rows) });
    expect(text).toContain('| 题 | 层 | 状态 | 答对 |');
    expect(text).toContain(`| ${rows[0].taskId} | L1 | completed | 是 |`);
    expect(text).toContain('| 否 |'); // 未答对的题如实标出
    // 只看正文（到"复现"一节之前）：脚注里本来就有一句"题面…不随仓库发布"的说明
    const body = text.slice(0, text.indexOf('### 复现'));
    expect(body).not.toMatch(/wrong-pred|gold-answer|the-right-answer|题面|some-error/);
    expect(body).not.toContain('预测');
    expect(leaksPrivateContent(text, rows)).toBeNull();
    expect(text).toContain('题面、模型预测与标准答案不随仓库发布');
  });

  it('带 details（含预测与标准答案）的报告会被 leaksPrivateContent 指出来', () => {
    const text = formatGaiaReport(summarizeGaia(rows), { ...meta, details: rows });
    const leak = leaksPrivateContent(text, rows);
    expect(leak).toContain('标准答案');
  });

  it('过短的答案（如 "2"）不做子串判断 — 靠白名单保证不进报告，不靠这一道', () => {
    const short: GaiaRow[] = [{ taskId: 't', level: '1', finalStatus: 'completed', correct: true, gold: '2', extracted: '2', question: '题面' }];
    expect(leaksPrivateContent('本次 2 题中正常完成 2 题', short)).toBeNull();
  });
});

describe('parsePublicReportArgs：公开报告拒绝带答案的逐题内容', () => {
  it('--with-details → 拒绝，并指明可用的替代参数', () => {
    const r = parsePublicReportArgs(['--report-only', 'x.json', '--with-details']);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain('--with-verdicts');
  });

  it('--with-verdicts → 允许；--comparison 带上文件路径', () => {
    expect(parsePublicReportArgs(['--report-only', 'x.json', '--with-verdicts'])).toEqual({ ok: true, withVerdicts: true, comparisonFile: undefined });
    expect(parsePublicReportArgs(['--report-only', 'x.json', '--with-verdicts', '--comparison', 'data/cmp.json'])).toEqual({ ok: true, withVerdicts: true, comparisonFile: 'data/cmp.json' });
    expect(parsePublicReportArgs(['--report-only', 'x.json'])).toEqual({ ok: true, withVerdicts: false, comparisonFile: undefined });
  });

  it('--comparison 后面没有跟文件 → 拒绝', () => {
    expect(parsePublicReportArgs(['--report-only', 'x.json', '--comparison']).ok).toBe(false);
    expect(parsePublicReportArgs(['--report-only', 'x.json', '--comparison', '--with-verdicts']).ok).toBe(false);
  });
});

describe('受控对比的逐题记录', () => {
  const comparison: GaiaComparison = {
    armA: 'v1.0.0',
    armB: 'v2.0.0',
    note: '其中若干题是重跑后的记录',
    rows: [
      { taskId: 'aaaa0001', level: '2', model: '模型甲', a: { correct: false, finalStatus: 'timeout', steps: 31, seconds: 1504, tokens: 1_313_000 }, b: { correct: false, finalStatus: 'timeout', steps: 31, seconds: 1505, tokens: 2_918_000 } },
      { taskId: 'bbbb0002', level: '1', model: '模型甲', a: { correct: false, finalStatus: 'completed', steps: 6, seconds: 50, tokens: 79_000 }, b: { correct: true, finalStatus: 'completed', steps: 5, seconds: 50, tokens: 70_000 } },
      { taskId: 'cccc0003', level: '3', model: '模型乙', a: { correct: true, finalStatus: 'completed', seconds: 10, tokens: 5_000 }, b: { correct: true, finalStatus: 'completed', seconds: 12, tokens: 6_000 } },
    ],
  };

  it('逐题表每格是"甲 / 乙"，未正常完成如实标出；合计行把换过模型的题单独算', () => {
    const text = formatGaiaReport(summarizeGaia(fixture()), { ...meta, comparison });
    expect(text).toContain('受控对比逐题记录（v2.0.0 相对 v1.0.0）');
    expect(text).toContain('其中若干题是重跑后的记录'); // 说明句写在逐题表前面
    expect(text).toContain('| aaaa0001 | L2 | 模型甲 | ✗（timeout） / ✗（timeout） | 31 / 31 | 1504 / 1505 | 1313 / 2918 |');
    expect(text).toContain('| bbbb0002 | L1 | 模型甲 | ✗ / ✓ | 6 / 5 | 50 / 50 | 79 / 70 |');
    expect(text).toContain('| cccc0003 | L3 | 模型乙 | ✓ / ✓ | — / — | 10 / 12 | 5 / 6 |'); // 没有步数记录就留 —，不编数
    expect(text).toContain('合计 3 对：v1.0.0 答对 1，v2.0.0 答对 2；未正常完成 1 / 1。');
    expect(text).toContain('其中 2 对两组全程使用同一模型（模型甲）：答对 0 / 1，总 token 1.4M / 3.0M；其余 1 对两组同时改用另一模型');
  });

  it('全部题目同一模型时，合计行直接给总 token', () => {
    const same = { ...comparison, rows: comparison.rows.slice(0, 2) };
    const text = formatGaiaReport(summarizeGaia(fixture()), { ...meta, comparison: same });
    expect(text).toContain('合计 2 对：v1.0.0 答对 0，v2.0.0 答对 1；未正常完成 1 / 1。总 token 1.4M / 3.0M。');
    expect(text).not.toContain('其余');
  });
});

/**
 * E4（2026-12-30）：① 同一份结果文件不许混入不同模型 / 提示词配置——续跑时配置不同的旧结果默认重滚；
 * ② 报告自动附警告："自己产数字的系统最容易被自己的数字骗"，把"这份数字哪里不可信"写进报告而不是等人事后想起来。
 */
describe('E4 · 续跑判定 shouldReroll', () => {
  const current: GaiaRunConfig = { profile: 'prof_a', promptHash: 'aaaa1111' };
  const done = (over: Partial<GaiaRow> = {}): GaiaRow => ({ taskId: 't1', level: '1', finalStatus: 'completed', correct: true, ...over });

  it('没有旧结果 / 旧结果没跑完 → 跑；指纹一致的旧结果 → 跳过（断点续跑的本意）', () => {
    expect(shouldReroll(undefined, current, { allowMixed: false })).toEqual({ reroll: true, reason: '还没有结果' });
    expect(shouldReroll(done({ finalStatus: 'timeout' }), current, { allowMixed: false }).reroll).toBe(true);
    expect(shouldReroll(done({ profile: 'prof_a', promptHash: 'aaaa1111' }), current, { allowMixed: false })).toEqual({ reroll: false, reason: '同一种跑法，沿用旧结果' });
  });

  it('换了模型 / 改了提示词的旧结果 → 默认重滚；--allow-mixed 才沿用；没有指纹的老结果按"来历不明"处理', () => {
    expect(shouldReroll(done({ profile: 'prof_b', promptHash: 'aaaa1111' }), current, { allowMixed: false }))
      .toEqual({ reroll: true, reason: '配置不同（换了模型或改了提示词），重滚' });
    expect(shouldReroll(done({ profile: 'prof_a', promptHash: 'bbbb2222' }), current, { allowMixed: false }).reroll).toBe(true);
    expect(shouldReroll(done(), current, { allowMixed: false })).toEqual({ reroll: true, reason: '旧结果没有配置指纹（来历不明），重滚' });
    expect(shouldReroll(done({ profile: 'prof_b', promptHash: 'aaaa1111' }), current, { allowMixed: true }).reroll).toBe(false);
    expect(shouldReroll(done({ profile: 'prof_b', promptHash: 'aaaa1111' }), current, { allowMixed: true }).reason).toContain('--allow-mixed');
    expect(shouldReroll(done(), current, { allowMixed: true }).reason).toContain('没有配置指纹');
  });
});

describe('E4 · 报告自动附警告 gaiaWarnings', () => {
  const rows = (n: number, over: Partial<GaiaRow> = {}) => Array.from({ length: n }, (_, i) => ({ ...row('1', i, 'completed', true), profile: 'prof_a', promptHash: 'aaaa1111', ...over }));

  it('大样本、全部完成、同一种配置 → 只剩"每题只跑一次"这一条', () => {
    const s = summarizeGaia(rows(40));
    expect(gaiaWarnings(s, rows(40))).toHaveLength(1);
    expect(gaiaWarnings(s, rows(40))[0]).toContain('k=1');
  });

  it('样本量小（< 30）/ 未完成占比高（≥ 20%）→ 各一条，带具体数字', () => {
    const small = summarizeGaia(rows(10));
    const w = gaiaWarnings(small, rows(10));
    expect(w.some(x => x.startsWith('样本量小（10 题，少于 30）'))).toBe(true);
    const manyTimeouts = summarizeGaia(rows(40, { finalStatus: 'timeout', correct: false }));
    const w2 = gaiaWarnings(manyTimeouts, rows(40));
    expect(w2.some(x => x.startsWith('未完成的题占 100.0%（40/40）'))).toBe(true);
    expect(gaiaWarnings(summarizeGaia(rows(40, { finalStatus: 'timeout', correct: false }).slice(0, 0)), undefined)).toEqual([]);
  });

  it('给了逐题记录：混了多种配置 / 有没指纹的老行 → 报出来；只给汇总（公开报告）看不出混配置，就不报', () => {
    const mixed = [...rows(30), ...rows(10, { profile: 'prof_b' })];
    const w = gaiaWarnings(summarizeGaia(mixed), mixed);
    expect(w.some(x => x.startsWith('结果文件里混了 2 种模型 / 提示词配置：') && x.includes('prof_a · aaaa1111（30 题）') && x.includes('prof_b · aaaa1111（10 题）'))).toBe(true);
    const legacy = [...rows(30), ...rows(5, { profile: undefined, promptHash: undefined })];
    expect(gaiaWarnings(summarizeGaia(legacy), legacy).some(x => x === '有 5 题的结果没有配置指纹（老版本的记录）：无法确认它们和其余的题是同一种跑法。')).toBe(true);
    expect(gaiaWarnings(summarizeGaia(mixed), undefined).some(x => x.includes('混了'))).toBe(false);
  });

  it('报告正文带"警告"一节（没有要提醒的就不带这一节）', () => {
    const text = formatGaiaReport(summarizeGaia(fixture()), { ...meta, details: fixture() });
    expect(text).toContain('## 警告');
    expect(text).toContain('- 每题只跑了一次（k=1）');
    expect(text).toContain('--allow-mixed');
    const bare = formatGaiaReport(summarizeGaia([]), meta);
    expect(bare).not.toContain('## 警告');
  });
});
