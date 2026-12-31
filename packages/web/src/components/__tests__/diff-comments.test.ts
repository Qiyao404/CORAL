import { describe, it, expect } from 'vitest';
import {
  MAX_LINE_COMMENT_CHARS, MAX_LINE_COMMENTS, REASON_CAP, composeLineFeedback, mergeReason, parseDiffRows, reasonRoom, type LineComment,
} from '../diff-comments';

/**
 * 审批卡的行级意见（2026-12-25）：对改动里的某一行写意见，拒绝时和说明合成一条带行号的反馈发给模型。
 * 行号来自统一 diff 的 @@ 头（新增行用新文件行号、被删行用旧文件行号）。
 * 服务端对拒绝说明截到 500 字（approval-reason 用例钉着）——所以合成的文本必须自己控制在 500 字以内，不能靠服务端截。
 */

const DIFF = [
  '--- a/src/timeout.ts',
  '+++ b/src/timeout.ts',
  '@@ -10,4 +10,5 @@',
  ' const a = 1;',
  '-const timeout = 30;',
  '+const timeout = 3000;',
  '+const retries = 2;',
  ' export default a;',
].join('\n');

describe('parseDiffRows · 每一行是什么、在文件里是第几行', () => {
  it('改动行带行号：新增行用新文件的行号，被删行用旧文件的行号；上下文行两个都有；文件头是 meta', () => {
    const rows = parseDiffRows(DIFF);
    expect(rows.map(r => r.raw)).toEqual(DIFF.split('\n')); // 原文一行不少、顺序不变
    expect(rows.map(r => [r.kind, r.newLine, r.oldLine])).toEqual([
      ['meta', null, null],
      ['meta', null, null],
      ['meta', null, null],
      ['context', 10, 10],
      ['del', null, 11],
      ['add', 11, null],
      ['add', 12, null],
      ['context', 13, 12],
    ]);
  });

  it('改动文本以两个减号或两个加号开头，也属于正文并分配行号', () => {
    const rows = parseDiffRows('--- a/file\n+++ b/file\n@@ -1,1 +1,1 @@\n---old\n+++new');
    expect(rows.slice(3)).toEqual([
      { raw: '---old', kind: 'del', oldLine: 1, newLine: null },
      { raw: '+++new', kind: 'add', oldLine: null, newLine: 1 },
    ]);
  });

  it('多个 hunk 各自从自己的 @@ 头重新数行号', () => {
    const two = ['@@ -1,2 +1,2 @@', ' a', '-b', '+B', '@@ -20,2 +30,2 @@', ' c', '+d', ' e'].join('\n');
    expect(parseDiffRows(two).map(r => [r.kind, r.newLine, r.oldLine])).toEqual([
      ['meta', null, null], ['context', 1, 1], ['del', null, 2], ['add', 2, null],
      ['meta', null, null], ['context', 30, 20], ['add', 31, null], ['context', 32, 21],
    ]);
  });

  it('降级显示的 diff（没有 @@ 头）：行还是照常列出来，但没有行号——没法对"第几行"留意见', () => {
    const degraded = ['[文件过大，已降级为首尾各 60 行对比]', '--- a/x (head)', '-旧行', '+++ b/x (tail)', '+新行'].join('\n');
    const rows = parseDiffRows(degraded);
    expect(rows.map(r => [r.kind, r.newLine, r.oldLine])).toEqual([
      ['meta', null, null], ['meta', null, null], ['del', null, null], ['meta', null, null], ['add', null, null],
    ]);
  });

  it('空 diff → 空数组；"\ No newline" 这类提示行算 meta', () => {
    expect(parseDiffRows('')).toEqual([]);
    expect(parseDiffRows('@@ -1,1 +1,1 @@\n-a\n+b\n\\ No newline at end of file').at(-1)).toMatchObject({ kind: 'meta' });
  });
});

describe('composeLineFeedback · 合成给模型看的逐行反馈', () => {
  it('每条写成 [+行号] / [-行号] + 意见，按行号排序，前面说明记号的意思', () => {
    const comments: LineComment[] = [
      { side: 'del', line: 11, text: '这一行别删，后面还在用' },
      { side: 'add', line: 12, text: '重试次数太多了' },
      { side: 'add', line: 11, text: '超时太短' },
    ];
    expect(composeLineFeedback(comments)).toBe(
      '逐行意见（+新增行 / -被删行，数字为文件行号）：[+11] 超时太短；[-11] 这一行别删，后面还在用；[+12] 重试次数太多了',
    );
  });

  it('没有意见 → 空串；意见文字两头的空白去掉，空的与超长的先收掉', () => {
    expect(composeLineFeedback([])).toBe('');
    expect(composeLineFeedback([{ side: 'add', line: 1, text: '   ' }, { side: 'add', line: 2, text: 'x'.repeat(500) }])).toBe(
      `逐行意见（+新增行 / -被删行，数字为文件行号）：[+2] ${'x'.repeat(MAX_LINE_COMMENT_CHARS)}`, 
    );
  });
});

describe('mergeReason · 说明 + 逐行意见，总共不超过 500 字', () => {
  it('两样都有 → 用换行接起来；只有一样 → 就那一样；都没有 → 空串', () => {
    const c: LineComment[] = [{ side: 'add', line: 11, text: '超时太短' }];
    expect(mergeReason('  再改一版  ', c)).toBe(`再改一版\n${composeLineFeedback(c)}`);
    expect(mergeReason('', c)).toBe(composeLineFeedback(c));
    expect(mergeReason('只写了说明', [])).toBe('只写了说明');
    expect(mergeReason('   ', [])).toBe('');
  });

  it('说明太长 → 给逐行意见让位：截到刚好凑满 500 字（意见一条不少）', () => {
    const comments: LineComment[] = Array.from({ length: MAX_LINE_COMMENTS }, (_, i) => ({ side: 'add' as const, line: i + 1, text: 'y'.repeat(MAX_LINE_COMMENT_CHARS) }));
    const merged = mergeReason('z'.repeat(500), comments);
    expect(merged).toHaveLength(REASON_CAP);
    expect(merged.startsWith('z'.repeat(reasonRoom(comments)))).toBe(true);
    expect(merged.endsWith(composeLineFeedback(comments))).toBe(true);
  });

  it('reasonRoom：没留意见时说明可以用满 500 字；留的意见越多，说明能写的越少，最少 0', () => {
    expect(reasonRoom([])).toBe(REASON_CAP);
    expect(reasonRoom([{ side: 'add', line: 1, text: 'a' }])).toBe(REASON_CAP - composeLineFeedback([{ side: 'add', line: 1, text: 'a' }]).length - 1);
    const many: LineComment[] = Array.from({ length: MAX_LINE_COMMENTS }, (_, i) => ({ side: 'add' as const, line: i + 1, text: 'y'.repeat(MAX_LINE_COMMENT_CHARS) }));
    expect(reasonRoom(many)).toBeGreaterThanOrEqual(0);
    expect(mergeReason('x'.repeat(500), many).length).toBeLessThanOrEqual(REASON_CAP);
  });

  it('上限常量：每条意见 40 字、最多 6 行（全留满约 320 字，离 500 还留得下说明）', () => {
    expect(MAX_LINE_COMMENT_CHARS).toBe(40);
    expect(MAX_LINE_COMMENTS).toBe(6);
    const full: LineComment[] = Array.from({ length: MAX_LINE_COMMENTS }, (_, i) => ({ side: 'add' as const, line: 100 + i, text: 'y'.repeat(MAX_LINE_COMMENT_CHARS) }));
    expect(composeLineFeedback(full).length).toBeLessThan(340);
    expect(reasonRoom(full)).toBeGreaterThan(160); // 全留满也还留得下一句说明
  });
});
