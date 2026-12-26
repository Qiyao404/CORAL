/**
 * 变异验证（2026-12-23）
 *
 * 规矩第 7 条："把实现改坏一处，应当有对应用例变红"。这个命令按清单逐条做，并盯住三件容易自欺的事：
 *   · 改坏之后是"这条用例红了"，不是"整个文件挂了"——被语法错误、import 失败杀死的测试不算数（报"无效"）；
 *   · 清单里写明必须红的用例，一条都不能还绿着（只看"有 N 条红了"会让互相掩护的两道防护漏掉一条）；
 *   · 做完文件必须一字不差地还原：改之前记哈希，还原之后再算一遍，对不上立刻停。
 * 变异之前先确认基线全绿；基线里有文件没加载起来，整组不跑。
 *
 * 清单是一份 JSON（默认 scripts/mutations.json），每一条：
 *   {
 *     "id": "随便起的唯一名字",
 *     "what": "这条变异在模拟什么 bug",
 *     "file": "仓库相对路径",
 *     "find": "要找的原文（必须在文件里恰好出现 1 次；单行，不要跨行）",
 *     "replace": "换成什么（要删掉原文就写空字符串）",
 *     "cwd": "packages/server",                 ← 测试在哪个包里跑（默认 packages/server）
 *     "tests": ["src/__tests__/x.test.ts"],     ← 跑哪些测试文件（相对 cwd）
 *     "mustRed": ["用例名片段", …]              ← 这些必须变红
 *   }
 *
 * 用法：
 *   npx tsx scripts/mutate.mts                  跑整份清单
 *   npx tsx scripts/mutate.mts --only a,b       只跑 id 是 a、b 的
 *   npx tsx scripts/mutate.mts --list           只列出清单，不跑
 *   npx tsx scripts/mutate.mts --save <文件>      把这次的报告另存一份（证据入库：docs/evidence/）
 *   也可以把清单路径当参数传入（以 .json 结尾的那个参数）
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { applyMutation, runVitest, matchNames, REPO_ROOT, type VitestRun } from './prove.mts';
import { execFileSync } from 'node:child_process';
import { relative } from 'node:path';

export interface Mutation {
  id: string;
  what: string;
  file: string;
  find: string;
  replace: string;
  cwd?: string;
  tests: string[];
  mustRed: string[];
}

/** 清单本身的体检：id 唯一且非空、必填项齐全。返回问题清单（空 = 合格） */
export function validateManifest(list: readonly unknown[]): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  list.forEach((m, i) => {
    const at = `第 ${i + 1} 条`;
    if (!m || typeof m !== 'object') { problems.push(`${at}：不是对象`); return; }
    const item = m as Partial<Mutation>;
    const name = item.id?.trim();
    if (!name) problems.push(`${at}：缺 id`);
    else if (seen.has(name)) problems.push(`${at}：id「${name}」重复`);
    else seen.add(name);
    const label = name ?? at;
    for (const key of ['what', 'file', 'find'] as const) if (typeof item[key] !== 'string' || !item[key]) problems.push(`${label}：缺 ${key}`);
    if (typeof item.replace !== 'string') problems.push(`${label}：缺 replace（要删掉原文就写空字符串）`);
    if (!Array.isArray(item.tests) || item.tests.length === 0) problems.push(`${label}：tests 不能为空`);
    if (!Array.isArray(item.mustRed) || item.mustRed.length === 0) problems.push(`${label}：mustRed 不能为空——不写明哪条必须红，就看不出有没有真的盯住`);
  });
  return problems;
}

export type Verdict =
  | { kind: 'killed'; redCount: number }
  | { kind: 'survived'; stillGreen: string[]; redCount: number }
  | { kind: 'invalid'; why: string };

/** 一次变异跑完测试之后下结论 */
export function judge(m: Pick<Mutation, 'mustRed'>, run: VitestRun): Verdict {
  if (!run.ran || run.loadError) return { kind: 'invalid', why: run.loadError ?? '没有拿到测试报告' };
  const stillGreen = m.mustRed.filter(needle => matchNames(run, needle).failed.length === 0);
  if (stillGreen.length) return { kind: 'survived', stillGreen, redCount: run.failed.length };
  return { kind: 'killed', redCount: run.failed.length };
}

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

/** 命令行参数 → 清单路径与要跑的 id（纯函数，有单元测试） */
export function parseCli(argv: readonly string[], repoRoot = REPO_ROOT): { manifest: string; only: string[]; list: boolean } {
  const manifestArg = argv.find(a => !a.startsWith('--') && a.endsWith('.json'));
  const onlyIndex = argv.indexOf('--only');
  const only = onlyIndex >= 0 ? (argv[onlyIndex + 1] ?? '').split(',').map(s => s.trim()).filter(Boolean) : [];
  return {
    manifest: manifestArg ? resolve(dirname(repoRoot), manifestArg) : join(repoRoot, 'scripts', 'mutations.json'),
    only,
    list: argv.includes('--list'),
  };
}

/** --save <文件>：报告另存的路径（按仓库根解析）；没写、或后面没跟文件 → null（纯函数，有单元测试） */
export function parseSavePath(argv: readonly string[], repoRoot = REPO_ROOT): string | null {
  const i = argv.indexOf('--save');
  const value = i >= 0 ? argv[i + 1] : undefined;
  return value && !value.startsWith('--') ? resolve(repoRoot, value) : null;
}

/** 仓库相对路径、正斜杠：屏幕输出与另存的报告里都这么写（报告会进公开目录，不能带本机绝对路径）（纯函数，有单元测试） */
export function repoRelPath(p: string, repoRoot = REPO_ROOT): string {
  return relative(repoRoot, p).replace(/\\/g, '/');
}

/** 报告正文：抬头（时间、基于的提交、清单）+ 这次打印的每一行（纯函数，有单元测试） */
export function renderReport(r: { generatedAt: string; commit: string; manifest: string; lines: string[] }): string {
  return [
    '# 变异验证报告',
    '',
    `- 生成时间：${r.generatedAt}`,
    `- 基于的提交：${r.commit}（工作区里可以带有未提交的改动）`,
    `- 清单：${r.manifest}`,
    '',
    '```',
    ...r.lines,
    '```',
    '',
  ].join('\n');
}

function main(): void {
  const { manifest: manifestPath, only, list: listOnly } = parseCli(process.argv.slice(2));
  const savePath = parseSavePath(process.argv.slice(2));
  /** 这次打印过的每一行——另存报告时原样收进去 */
  const report: string[] = [];
  const out = (line: string) => { console.log(line); report.push(line); };

  const parsed: unknown = JSON.parse(readFileSync(manifestPath, 'utf-8'));
  if (!Array.isArray(parsed)) { console.error('清单要是一个数组'); process.exit(2); }
  const problems = validateManifest(parsed);
  if (problems.length) { console.error(`清单不合格：\n  ${problems.join('\n  ')}`); process.exit(2); }
  const all = parsed as Mutation[];
  const selected = only.length ? all.filter(m => only.includes(m.id)) : all;
  const unknown = only.filter(id => !all.some(m => m.id === id));
  if (unknown.length) { console.error(`清单里没有这些 id：${unknown.join('、')}`); process.exit(2); }
  if (listOnly) {
    for (const m of selected) console.log(`${m.id}\n    ${m.file}\n    跑：${m.tests.join(' ')}\n    必须红：${m.mustRed.join(' / ')}`);
    return;
  }

  out(`变异验证：${selected.length} 条（清单：${repoRelPath(manifestPath)}）`);
  const baselines = new Map<string, VitestRun>();
  const results: Array<{ m: Mutation; verdict: Verdict }> = [];
  let aborted = '';

  for (const m of selected) {
    const cwdRel = m.cwd ?? 'packages/server';
    const cwd = join(REPO_ROOT, cwdRel);
    const groupKey = `${cwdRel}::${[...m.tests].sort().join(',')}`;
    if (!baselines.has(groupKey)) {
      out(`· 基线（${cwdRel}：${m.tests.join(' ')}）…`);
      const base = runVitest(cwd, m.tests);
      baselines.set(groupKey, base);
      if (!base.ran || base.loadError || base.failed.length) {
        aborted = `基线不是全绿，先让基线全绿再来变异（${base.loadError ?? `有 ${base.failed.length} 条红：${base.failed.slice(0, 3).join('；')}`}）`;
        break;
      }
      out(`  全绿，${base.passed.length} 条`);
    }

    const abs = join(REPO_ROOT, m.file);
    const original = readFileSync(abs, 'utf-8');
    const before = sha256(original);
    const { text: mutated, count } = applyMutation(original, m.find, m.replace);
    if (count !== 1) {
      results.push({ m, verdict: { kind: 'invalid', why: `要找的原文在 ${m.file} 里出现了 ${count} 次（要恰好 1 次）——清单过期了` } });
      out(`  ? ${m.id}：清单过期（要找的原文出现 ${count} 次）`);
      continue;
    }
    writeFileSync(abs, mutated, 'utf-8');
    let run: VitestRun;
    try {
      run = runVitest(cwd, m.tests);
    } finally {
      writeFileSync(abs, original, 'utf-8');
    }
    if (sha256(readFileSync(abs, 'utf-8')) !== before) {
      aborted = `${m.file} 还原之后与原文不一致——停下来，先检查这个文件`;
      break;
    }
    const verdict = judge(m, run);
    results.push({ m, verdict });
    if (verdict.kind === 'killed') out(`  ✓ ${m.id}：红了 ${verdict.redCount} 条，必须红的都在内`);
    else if (verdict.kind === 'survived') out(`  ✗ ${m.id}：存活——这些仍然绿着：${verdict.stillGreen.join('；')}`);
    else out(`  ? ${m.id}：无效——${verdict.why}`);
  }

  const killed = results.filter(r => r.verdict.kind === 'killed').length;
  const survived = results.filter(r => r.verdict.kind === 'survived');
  const invalid = results.filter(r => r.verdict.kind === 'invalid');
  out(`\n结果：杀死 ${killed} / 存活 ${survived.length} / 无效 ${invalid.length} / 共 ${selected.length}；还原后核对 ${results.length} 个文件，哈希全部一致。`);
  if (aborted) console.error(aborted);
  if (savePath) {
    let commit = '未知';
    try { commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf-8' }).trim(); } catch { /* 不在 git 仓库里 */ }
    mkdirSync(dirname(savePath), { recursive: true });
    writeFileSync(savePath, renderReport({
      generatedAt: new Date().toISOString(), commit,
      manifest: repoRelPath(manifestPath),
      lines: report,
    }), 'utf-8');
    console.log(`报告已存：${repoRelPath(savePath)}`);
  }
  process.exit(aborted || survived.length || invalid.length || killed !== selected.length ? 1 : 0);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
