/**
 * 证明修复（2026-12-23）
 *
 * 规矩第 6 条"先红后绿"过去只能靠自觉：说"这条用例改之前是红的"，可没人看见过它红。这个命令把它变成能出示的证据：
 *   ① 把最近一次提交（HEAD）原样导出到临时目录，只把指定的测试文件换成工作区里的版本 → 在那里跑：指定的用例必须是红的；
 *   ② 在工作区里再跑一遍：必须全绿。
 * 两头都成立才打印"证明成立"。任何一头不成立，退出码 1，并说明是哪一头、差在哪。
 *
 * 以下情况会明确报"不算数"，而不是悄悄算过（退出码 2）：
 *   · 基线里整个测试文件没加载起来——多半是新测试 import 了改动前还不存在的模块，这是"缺东西"，不是"用例红"；
 *     这种情况要么把用例写成在测试内部动态 import，要么改用 mutate.mts 对改动后的实现做变异来证明；
 *   · 指定的用例在基线里根本不存在。
 * 脚本判断不了的一种情况要自己看：基线里确实红了，但红的原因和这次的修复无关。
 *
 * 不动你的工作区：导出用的是 git 的只读检出，临时目录用完即删；依赖不重装，用目录链接指回本机的 node_modules
 * （删临时目录之前先逐个摘掉链接，摘不干净就停下来报告，绝不带着链接去删目录）。
 *
 * 用法：
 *   npx tsx scripts/prove.mts --tests src/__tests__/migrate.test.ts --red "旧程序遇到新数据库" --red "CORAL_ALLOW_NEWER_DB"
 *     --tests  测试文件，相对 --cwd，可多个        --cwd   所在的工作区包目录，默认 packages/server
 *     --red    必须在基线变红的用例（名字片段，要能对上至少一条；可多个）
 *     --keep   保留临时目录（要亲自看基线输出的时候用；用完自己删）
 */
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

// ─── 纯逻辑（有单元测试）───────────────────────────────────────────────────

export interface VitestRun {
  /** 通过的用例全名 */
  passed: string[];
  /** 失败的用例全名 */
  failed: string[];
  /** 有测试文件没加载起来（import 失败、语法错误）时的说明；全部加载成功为 null */
  loadError: string | null;
  /** 运行器有没有跑出一份报告 */
  ran: boolean;
}

export const NO_REPORT = (stderr: string): VitestRun => ({
  passed: [], failed: [], ran: false,
  loadError: `没有拿到测试报告（运行器没跑起来）${stderr ? `：${stderr}` : ''}`,
});

/** 解析运行器的 JSON 报告。文件级失败且没有任何一条用例失败 = 这个文件没加载起来 */
export function parseVitestJson(report: unknown): VitestRun {
  const passed: string[] = [];
  const failed: string[] = [];
  const loadErrors: string[] = [];
  const files = (report as { testResults?: unknown }).testResults;
  if (!Array.isArray(files)) return NO_REPORT('报告里没有 testResults');
  for (const f of files as Array<{ name: string; status: string; message?: string; assertionResults?: Array<{ fullName: string; status: string }> }>) {
    const assertions = f.assertionResults ?? [];
    for (const a of assertions) {
      if (a.status === 'passed') passed.push(a.fullName);
      else if (a.status === 'failed') failed.push(a.fullName);
    }
    if (f.status === 'failed' && !assertions.some(a => a.status === 'failed')) {
      loadErrors.push(`${relative(REPO_ROOT, f.name).split(sep).join('/')}：${(f.message ?? '').split(/\r?\n/).find(l => l.trim()) ?? '（没有说明）'}`);
    }
  }
  return { passed, failed, loadError: loadErrors.length ? loadErrors.join('；') : null, ran: true };
}

/** 名字片段 → 对上了哪些用例。对不上（0 条）就是没这条用例 */
export function matchNames(run: Pick<VitestRun, 'passed' | 'failed'>, needle: string): { failed: string[]; passed: string[] } {
  return {
    failed: run.failed.filter(n => n.includes(needle)),
    passed: run.passed.filter(n => n.includes(needle)),
  };
}

/** 把一段文本改坏一处。返回改坏后的文本与 `find` 出现的次数（不是恰好 1 次就不能用：找不到等于没改，多处等于改过头） */
export function applyMutation(text: string, find: string, replace: string): { text: string; count: number } {
  if (!find) return { text, count: 0 };
  const parts = text.split(find);
  return { text: parts.join(replace), count: parts.length - 1 };
}

// ─── 跑测试、搭基线 ───────────────────────────────────────────────────────

/** 从 cwd 往上找 node_modules/vitest/vitest.mjs：直接用 node 跑它，不经 shell（命令行里拼引号必炸） */
function findVitestEntry(cwd: string): string {
  let dir = resolve(cwd);
  for (;;) {
    const candidate = join(dir, 'node_modules', 'vitest', 'vitest.mjs');
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) throw new Error(`从 ${cwd} 往上找不到 node_modules/vitest/vitest.mjs——先 npm install`);
    dir = parent;
  }
}

/** 在 cwd 里跑指定的测试文件，返回结构化结果。用例失败不算异常（那正是要看的东西）；拿不到报告才算 */
export function runVitest(cwd: string, tests: readonly string[]): VitestRun {
  const outDir = mkdtempSync(join(tmpdir(), 'coral-vitest-json-'));
  const out = join(outDir, 'report.json');
  let stderr = '';
  try {
    execFileSync(process.execPath, [findVitestEntry(cwd), 'run', ...tests, '--reporter=json', `--outputFile=${out}`], {
      cwd, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024,
      env: { ...process.env, NO_COLOR: '1' },
    });
  } catch (err) {
    stderr = String((err as { stderr?: Buffer }).stderr ?? '');
  }
  if (!existsSync(out)) {
    rmSync(outDir, { recursive: true, force: true });
    return NO_REPORT(stderr.trim().split(/\r?\n/).slice(-6).join('\n'));
  }
  const run = parseVitestJson(JSON.parse(readFileSync(out, 'utf-8')));
  rmSync(outDir, { recursive: true, force: true });
  return run;
}

/**
 * 把 HEAD 的内容原样导出到 dest：只读操作，不动工作区，不登记 worktree。
 * 做法是用一份临时的索引文件让 git 把 HEAD 检出到 dest（工作区自己的索引不受影响）；
 * 不走 tar——Windows 上 Git 自带的 tar 会把反斜杠路径转坏。
 * 最后在 dest 里建一个 git 索引：有些检查靠 git 索引数文件，基线里要能一样跑。
 */
export function exportHeadTo(repoRoot: string, dest: string): void {
  const git = (args: string[], cwd: string, env: NodeJS.ProcessEnv = process.env) =>
    execFileSync('git', args, { cwd, env, stdio: ['ignore', 'ignore', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
  const scratchIndex = join(dest, '..', 'export-index');
  const env = { ...process.env, GIT_INDEX_FILE: scratchIndex };
  git(['read-tree', 'HEAD'], repoRoot, env);
  git(['checkout-index', '-a', '-f', `--prefix=${dest.split(sep).join('/')}/`], repoRoot, env);
  rmSync(scratchIndex, { force: true });
  git(['init', '-q'], dest);
  git(['add', '-A'], dest);
}

/** 让 dest 用上 src 已装好的依赖：根目录与各工作区包的 node_modules 各建一个目录链接。返回建了的链接（摘的时候用） */
export function linkDependencies(src: string, dest: string): string[] {
  const links: string[] = [];
  const candidates = [join(src, 'node_modules')];
  const packagesDir = join(src, 'packages');
  if (existsSync(packagesDir)) {
    for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
      if (entry.isDirectory()) candidates.push(join(packagesDir, entry.name, 'node_modules'));
    }
  }
  for (const target of candidates) {
    if (!existsSync(target)) continue;
    const link = join(dest, relative(src, target));
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
    links.push(link);
  }
  return links;
}

/** 逐个摘掉链接；有一个摘不掉就返回 false——调用方必须停下来，不能带着链接去删目录（会删到真正的 node_modules） */
export function unlinkAll(links: readonly string[]): boolean {
  let ok = true;
  for (const link of links) {
    try { unlinkSync(link); } catch { /* 已经不在了 */ }
    if (existsSync(link)) ok = false;
  }
  return ok;
}

// ─── 命令行入口 ───────────────────────────────────────────────────────────

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
function args(name: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < process.argv.length; i++) if (process.argv[i] === name && process.argv[i + 1]) out.push(process.argv[++i]);
  return out;
}

function main(): void {
  const tests = args('--tests');
  const red = args('--red');
  const cwdRel = arg('--cwd') ?? 'packages/server';
  const keep = process.argv.includes('--keep');
  if (tests.length === 0 || red.length === 0) {
    console.error('用法：npx tsx scripts/prove.mts --tests <测试文件> [--cwd packages/server] --red <用例名片段> [--red …] [--keep]');
    process.exit(2);
  }
  const cwd = join(REPO_ROOT, cwdRel);

  const scratch = mkdtempSync(join(tmpdir(), 'coral-prove-'));
  const baseline = join(scratch, 'baseline');
  mkdirSync(baseline);
  let links: string[] = [];
  // 退出码在清理之后才落地：process.exit 不会执行 finally，写在前面的清理就白写了
  let exitCode = 0;
  try {
    console.log(`① 导出 HEAD 到临时目录，换上 ${tests.length} 个测试文件，在基线里跑…`);
    exportHeadTo(REPO_ROOT, baseline);
    links = linkDependencies(REPO_ROOT, baseline);
    for (const t of tests) {
      const from = join(cwd, t);
      if (!existsSync(from)) throw new Error(`工作区里没有这个测试文件：${join(cwdRel, t)}`);
      mkdirSync(dirname(join(baseline, cwdRel, t)), { recursive: true });
      copyFileSync(from, join(baseline, cwdRel, t));
    }
    const base = runVitest(join(baseline, cwdRel), tests);

    console.log(`   基线：通过 ${base.passed.length} 条，失败 ${base.failed.length} 条${base.loadError ? `；有文件没加载起来` : ''}`);
    let inconclusive = false;
    let notRed = false;
    for (const needle of red) {
      const m = matchNames(base, needle);
      if (m.failed.length === 0 && m.passed.length === 0) {
        console.error(`   ✗ 「${needle}」：基线里没有这条用例（文件没加载起来，或这条用例在基线里还不存在）——不算证明`);
        inconclusive = true;
      } else if (m.failed.length === 0) {
        console.error(`   ✗ 「${needle}」：基线里没有红（它通过了 ${m.passed.length} 条）`);
        notRed = true;
      } else {
        console.log(`   ✓ 「${needle}」：基线里红了 ${m.failed.length} 条`);
      }
    }
    if (base.loadError) console.error(`   基线里没加载起来的文件：${base.loadError}`);

    console.log('② 在工作区里跑同一批测试…');
    const current = runVitest(cwd, tests);
    const green = current.ran && current.loadError === null && current.failed.length === 0;
    console.log(`   工作区：通过 ${current.passed.length} 条，失败 ${current.failed.length} 条`);
    if (!green) {
      for (const f of current.failed) console.error(`   ✗ 仍然红：${f}`);
      if (current.loadError) console.error(`   ✗ 有文件没加载起来：${current.loadError}`);
    }

    if (inconclusive || notRed || !green) {
      console.error(`\n证明不成立（${inconclusive ? '基线无法判断' : notRed ? '基线没有红' : '工作区没有全绿'}）。`);
      exitCode = inconclusive ? 2 : 1;
    } else {
      console.log(`\n证明成立：${red.length} 条用例在改动前红、在改动后绿。`);
    }
  } catch (err) {
    console.error(`\n没跑完：${(err as Error).message}`);
    exitCode = 2;
  } finally {
    if (keep) {
      console.log(`临时目录保留在：${scratch}（依赖是目录链接，删目录前先摘掉链接）`);
    } else {
      // 先摘链接，再删目录；链接摘不干净就不删，停下来报告
      if (unlinkAll(links)) rmSync(scratch, { recursive: true, force: true });
      else { console.error(`临时目录没删成（有目录链接摘不掉，带着链接删目录会删到真正的依赖）：${scratch}`); exitCode = exitCode || 2; }
    }
  }
  process.exit(exitCode);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
