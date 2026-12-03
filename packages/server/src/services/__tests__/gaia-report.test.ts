import { describe, it, expect } from 'vitest';
import { summarizeGaia, formatGaiaReport } from '../../../../../scripts/gaia-report.mts';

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
