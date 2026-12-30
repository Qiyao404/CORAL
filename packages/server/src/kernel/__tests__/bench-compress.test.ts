import { describe, it, expect } from 'vitest';
import {
  PROBE_POSITIONS, FACT, CONTROL_POSITION, WORST_GAP_THRESHOLD_PT, buildProbeTranscript, factStepOf, chunkTruncateSummarizer,
  runCompressProbe, renderProbeReport, DEFAULT_PROBE,
} from '../../../../../scripts/bench-compress.mts';

/**
 * C6 · 压缩评测台（只证明尺子本身量得准；真实模型那一档要维护者点头才跑）。
 *  · 事实确实埋在想要的位置、且只出现一次；
 *  · 对照组（被原样保留的那一步）必须召回；
 *  · 带相位敏感性的桩摘要器 → 评测台量得出"最差位置"；
 *  · 全保留的摘要器 → 各位置持平。
 */

describe('C6 · 评测台：事实埋得对', () => {
  it('5 个位置各不相同（深 / 紧邻保留边界前后各差一步），事实在转录里只出现一次、就在那一步的 tool 结果里', () => {
    const steps = PROBE_POSITIONS.map(p => factStepOf(p));
    expect(new Set(steps).size).toBe(PROBE_POSITIONS.length);
    expect(factStepOf('just-after-keep') - factStepOf('just-before-keep')).toBe(1);
    // 保留边界按消息条数算（40 步 = 81 条，留最后 8 条 → 第 36 步起被原样保留）
    expect(factStepOf('just-after-keep')).toBe(36);
    expect(factStepOf('just-before-keep')).toBe(35);
    // 对照组的那条 tool 结果必须真的落在保留区里——第一版按步数算边界，把会被摘要的一步当成了对照组
    const controlToolIndex = 1 + factStepOf('just-after-keep') * 2 + 1;
    expect(controlToolIndex).toBeGreaterThanOrEqual(1 + DEFAULT_PROBE.steps * 2 - DEFAULT_PROBE.keepRecent);
    const beforeToolIndex = 1 + factStepOf('just-before-keep') * 2 + 1;
    expect(beforeToolIndex).toBeLessThan(1 + DEFAULT_PROBE.steps * 2 - DEFAULT_PROBE.keepRecent);
    for (const p of PROBE_POSITIONS) {
      const t = buildProbeTranscript(p);
      const withFact = t.filter(m => m.content.includes(FACT));
      expect(withFact, p).toHaveLength(1);
      expect(withFact[0].role, p).toBe('tool');
      expect(t.length).toBe(1 + DEFAULT_PROBE.steps * 2);
    }
    // 没埋事实的位置之外，填充文本里不会碰巧出现这条事实
    expect(buildProbeTranscript('shallow').filter(m => m.content.includes(FACT)).length).toBe(1);
  });
});

describe('C6 · 评测台：量得出位置差异', () => {
  it('带相位敏感性的桩：对照组必须召回，有的位置丢失，报告给出最差位置与差值', async () => {
    const run = await runCompressProbe({ summarize: chunkTruncateSummarizer() });
    expect(run.valid).toBe(true); // 前提：对照组召回 + 每个位置都真的触发了压缩
    expect(run.recall[CONTROL_POSITION]).toBe(1);
    expect(run.rows.every(r => r.compressed)).toBe(true);
    expect(run.worstRecall).toBe(0);
    expect(run.averageRecall).toBeLessThan(1);
    expect(run.gapPt).toBeGreaterThan(WORST_GAP_THRESHOLD_PT);
    expect(run.verdict).toBe('structural');
    const text = renderProbeReport(run);
    expect(text).toContain(`最差 ${run.worst} 0.00`);
    expect(text).toContain('值得改压缩的结构');
  });

  it('摘要器什么都不留（空摘要）→ 判"摘要本身在丢内容"，不赖位置；每个位置重复时命中数按次累计', async () => {
    const lossy = await runCompressProbe({ summarize: async () => '', repeat: 2 });
    expect(lossy.valid).toBe(true); // 对照组原样保留 → 召回；每次都触发了压缩
    expect(lossy.recall[CONTROL_POSITION]).toBe(1);
    expect(lossy.summarizedAverage).toBe(0);
    expect(lossy.verdict).toBe('lossy');
    expect(renderProbeReport(lossy)).toContain('摘要本身在丢内容');
    // 确定性的桩重复 3 次：每个位置的命中数只能是 0 或 3；跑满 3 次就不再提醒"样本太小"
    const stub = await runCompressProbe({ summarize: chunkTruncateSummarizer(), repeat: 3 });
    expect(stub.rows.every(r => r.repeat === 3 && (r.hits === 0 || r.hits === 3))).toBe(true);
    expect(renderProbeReport(stub)).not.toContain('提醒：每个位置只跑了不到 3 次');
    expect(renderProbeReport(stub)).toContain('每个位置重复 3 次');
  });

  it('全保留的摘要器 → 各位置持平、差 0；没触发压缩或对照组丢失 → 评测作废', async () => {
    const perfect = await runCompressProbe({ summarize: async t => t });
    expect(perfect.recall).toEqual(Object.fromEntries(PROBE_POSITIONS.map(p => [p, 1])));
    expect(perfect.gapPt).toBe(0);
    expect(perfect.verdict).toBe('ok');
    // 阈值定得太高 → 根本不压缩 → 作废（不拿"没压缩所以都在"充数）
    const idle = await runCompressProbe({ summarize: chunkTruncateSummarizer(), maxTotalChars: 10_000_000 });
    expect(idle.rows.every(r => !r.compressed)).toBe(true);
    expect(idle.verdict).toBe('invalid');
    expect(renderProbeReport(idle)).toContain('评测作废');
  });
});
