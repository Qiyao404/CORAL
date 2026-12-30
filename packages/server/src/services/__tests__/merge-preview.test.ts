import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync, existsSync, readdirSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

/**
 * C7 · 记忆整理的"预演 + 预算"（2026-12-30）
 *
 * 合并本来就有备份、全保留、丢内容检测、撤销；缺的是"落盘之前先出一份预演报告"和"合并体的体积上限"。
 *  · previewMerge：只看、不落盘——长度兜底（合并体不到原文 30%）、覆盖检查（哪些原文行整个消失）、预算（合并体最多多少字符）；
 *  · POST /api/memory/merge/preview：真的调模型出合并稿，但不写盘；
 *  · POST /api/memory/merge 带 maxChars：超预算拒绝落盘；响应带预演摘要。
 */

const tmp = mkdtempSync(join(tmpdir(), 'coral-merge-preview-'));
process.env.DATABASE_PATH = join(tmp, 'merge.db');
process.env.MEMORY_DIR = join(tmp, 'memory');

const Fastify = (await import('fastify')).default;
const { MemoryService } = await import('../memory-service.js');
const { previewMerge, buildMergePrompt, mergeInto, MERGE_MIN_RATIO } = await import('../memory-router.js');
const { registerMemoryRoutes } = await import('../../api/memory.routes.js');
const { closeDb } = await import('../../store/index.js');

const A = '# 偏好\n喜欢简短的回答\n重要的日期是 2026-01-02\n';
const B = '# 工具\n抓取网页前先看 robots\n';
const FULL = '# 偏好与工具\n\n喜欢简短的回答\n重要的日期是 2026-01-02\n\n抓取网页前先看 robots\n';
/** 丢了 robots 那一行（日期那行还在） */
const LOSSY = '# 偏好与工具\n\n喜欢简短的回答\n重要的日期是 2026-01-02\n';
const sources = [{ name: 'a.md', content: A }, { name: 'b.md', content: B }];
/** 预演与落盘都以"去掉首尾空白"的合并稿为准 */
const FULL_T = FULL.trim();

describe('C7 · previewMerge：只看、不落盘', () => {
  it('全保留的合并稿 → ok：没有消失的行、预算内', () => {
    const p = previewMerge(sources, FULL);
    expect(p.verdict).toBe('ok');
    expect(p.vanished).toEqual([]);
    expect(p.coverage.vanished).toBe(0);
    expect(p.problems).toEqual([]);
    expect(p.warnings).toEqual([]);
    expect(p.withinBudget).toBe(true);
    expect(p.sourceChars).toBe(A.length + B.length);
    expect(p.mergedChars).toBe(FULL_T.length);
  });

  it('丢了行 → warn：把消失的原文行列出来，但不拦（落盘与否由调用方按报告决定）', () => {
    const p = previewMerge(sources, LOSSY);
    expect(p.verdict).toBe('warn');
    expect(p.vanished).toEqual(['抓取网页前先看 robots']);
    expect(p.warnings.join('\n')).toContain('抓取网页前先看 robots');
    expect(p.problems).toEqual([]);
  });

  it('合并体不到原文 30% → reject；带预算且超出 → reject 并写明超了多少', () => {
    const stub = 'x'.repeat(Math.floor((A.length + B.length) * MERGE_MIN_RATIO) - 1);
    const short = previewMerge(sources, stub);
    expect(short.verdict).toBe('reject');
    expect(short.lengthOk).toBe(false);
    expect(short.problems[0]).toContain('长度异常');
    expect(previewMerge(sources, FULL, { maxChars: FULL_T.length - 1 })).toMatchObject({ verdict: 'reject', withinBudget: false, overChars: 1 });
    expect(previewMerge(sources, FULL, { maxChars: FULL_T.length - 1 }).problems[0]).toContain('超出预算 1');
    expect(previewMerge(sources, FULL, { maxChars: FULL_T.length }).verdict).toBe('ok');
    expect(previewMerge(sources, FULL, { maxChars: 0 }).withinBudget).toBe(true); // 0 / 不填 = 不限
  });

  it('合并提示只有一份（手动合并与自动整理共用）', () => {
    const prompt = buildMergePrompt(sources);
    expect(prompt).toContain('===== FILE: a.md =====');
    expect(prompt).toContain('===== FILE: b.md =====');
    expect(prompt).toContain('nothing may be dropped');
  });
});

describe('C7 · mergeInto 落盘前先过预演', () => {
  it('超预算 → 抛错、一个文件都不动；正常 → 落盘并带回预演摘要', async () => {
    const svc = new MemoryService(process.env.MEMORY_DIR!);
    for (const s of sources) svc.write(s.name, s.content);
    const llm = { chat: async () => ({ content: FULL }) } as any;
    await expect(mergeInto(svc, llm, ['a.md', 'b.md'], 'a.md', { maxChars: 10 })).rejects.toThrow(/超出预算/);
    expect(svc.read('a.md')?.content).toBe(A);
    expect(svc.read('b.md')?.content).toBe(B);
    const r = await mergeInto(svc, llm, ['a.md', 'b.md'], 'a.md', { maxChars: 10_000 });
    expect(r.preview.verdict).toBe('ok');
    expect(svc.read('a.md')?.content).toContain(FULL_T); // 落盘时可能在头部加信任 / 来源标记，正文在即可
    expect(svc.read('b.md')).toBeNull();
  });
});

describe('C7 · 接口：预演不写盘；合并带预算', () => {
  let app: ReturnType<typeof Fastify>;
  let draft = FULL;
  let calls = 0;
  beforeAll(async () => {
    const svc = new MemoryService(process.env.MEMORY_DIR!);
    svc.write('p-a.md', A);
    svc.write('p-b.md', B);
    app = Fastify({ logger: false });
    registerMemoryRoutes(app, { mergeLlm: () => ({ chat: async () => { calls++; return { content: draft }; } }) } as any);
    await app.ready();
  });
  afterAll(async () => { await app.close(); closeDb(); rmSync(tmp, { recursive: true, force: true }); });
  const post = (url: string, payload: unknown) => app.inject({ method: 'POST', url, headers: { 'content-type': 'application/json' }, payload: payload as any });

  const mergeManifests = () => (existsSync(join(process.env.MEMORY_DIR!, '.history')) ? readdirSync(join(process.env.MEMORY_DIR!, '.history')).filter(f => f.startsWith('merge-')) : []);

  it('POST /api/memory/merge/preview：调模型出合并稿，返回预演报告；文件一个字不变、不产生新的备份或清单', async () => {
    const svc = new MemoryService(process.env.MEMORY_DIR!);
    const manifestsBefore = mergeManifests().length;
    const res = await post('/api/memory/merge/preview', { names: ['p-a.md', 'p-b.md'], target: 'p-a.md' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(calls).toBeGreaterThan(0); // 前提：模型确实被调了
    expect(body.merged).toBe(FULL_T);
    expect(body.preview.verdict).toBe('ok');
    expect(svc.read('p-a.md')?.content).toBe(A);
    expect(svc.read('p-b.md')?.content).toBe(B);
    expect(mergeManifests()).toHaveLength(manifestsBefore); // 预演不落盘：没有新的合并清单
  });

  it('预演报告丢了行时如实标 warn；正式合并超预算 → 502 且不写盘；预算内 → 落盘，响应带预演', async () => {
    const svc = new MemoryService(process.env.MEMORY_DIR!);
    draft = LOSSY;
    const warn = (await post('/api/memory/merge/preview', { names: ['p-a.md', 'p-b.md'] })).json();
    expect(warn.preview.verdict).toBe('warn');
    expect(warn.preview.vanished).toEqual(['抓取网页前先看 robots']);

    draft = FULL;
    const rejected = await post('/api/memory/merge', { names: ['p-a.md', 'p-b.md'], target: 'p-a.md', maxChars: 5 });
    expect(rejected.statusCode).toBe(502);
    expect(String(rejected.json().error)).toContain('超出预算');
    expect(svc.read('p-a.md')?.content).toBe(A);
    expect(svc.read('p-b.md')?.content).toBe(B);

    const ok = await post('/api/memory/merge', { names: ['p-a.md', 'p-b.md'], target: 'p-a.md', maxChars: 100_000 });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().preview.verdict).toBe('ok');
    expect(readFileSync(join(process.env.MEMORY_DIR!, 'p-a.md'), 'utf-8')).toContain(FULL_T);
    expect(svc.read('p-b.md')).toBeNull();
  });

  it('合并时带上预演看过的稿子 → 不再调模型，落盘的就是这一稿；稿子本身没过预演 → 照样拒绝', async () => {
    const svc = new MemoryService(process.env.MEMORY_DIR!);
    svc.write('q-a.md', A);
    svc.write('q-b.md', B);
    const before = calls;
    const ok = await post('/api/memory/merge', { names: ['q-a.md', 'q-b.md'], target: 'q-a.md', merged: LOSSY });
    expect(ok.statusCode).toBe(200); // warn 不拦：有提醒，但可以落盘
    expect(ok.json().preview.verdict).toBe('warn');
    expect(calls).toBe(before); // 前提：没再调模型
    expect(readFileSync(join(process.env.MEMORY_DIR!, 'q-a.md'), 'utf-8')).toContain(LOSSY.trim());
    const bad = await post('/api/memory/merge', { names: ['q-a.md', 'q-b.md'], target: 'q-a.md', merged: 'x' });
    expect(bad.statusCode).toBe(404); // q-b.md 已经在上一步并掉了
    svc.write('q-b.md', B);
    const rejected = await post('/api/memory/merge', { names: ['q-a.md', 'q-b.md'], target: 'q-a.md', merged: '太短' });
    expect(rejected.statusCode).toBe(502);
    expect(String(rejected.json().error)).toContain('长度异常');
    expect(calls).toBe(before);
  });
});
