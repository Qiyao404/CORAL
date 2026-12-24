/**
 * 依赖方向检查（2026-12-23）
 *
 * 规则表与 AGENTS.md「模块依赖方向」那张表是同一份内容的两处落点：
 *   · 这里的 LAYER_RULES 是机器读的，AGENTS.md 里是给人看的；
 *   · 两边走形 → 测试红（packages/server/src/__tests__/dep-rules.test.ts 盯着逐字一致）。
 *
 * 为什么要机器查：依赖方向是"每次只破一点、破到后来理不清"的那类事——底层某个文件图省事引用了上层的
 * 一个工具函数，当时没事，过两个版本底层就离不开上层了，单测起不来、改一处牵全身。写进规矩没人逐条看，
 * 对账脚本（scripts/reconcile.mts）每次提交前跑它，CI 里跟着对账脚本一起跑。也可以单独跑：
 *   npx tsx scripts/dep-rules.mts
 *
 * 零依赖：只读源码文本里的 import 路径，不做类型解析。代价与边界（如实）：
 *   · 只认相对路径的 import——这个仓库的 tsconfig 没配路径别名，所以够用；哪天配了别名，这里要跟着补；
 *   · 先把注释和字符串字面量里的内容抹掉再找 import（注释里写"不要 from '../api/…'"不算违规），
 *     正则字面量里的引号认不出来，最坏情况是同一行之后的 import 被漏看（漏看的那一行到下一行换行为止）。
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve, dirname, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { builtinModules } from 'node:module';

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SERVER_SRC = join('packages', 'server', 'src');

export type LayerRule =
  | { id: string; layer: string; allow: string[]; exceptions?: ReadonlyArray<{ from: string; to: string; why: string }>; note: string }
  | { id: string; layer: string; deny: string[]; note: string };

/** 规则 DEP-01 与 DEP-09 不针对某一层，单独列在下面 */
export const LAYER_RULES: readonly LayerRule[] = [
  { id: 'DEP-02', layer: 'providers', allow: ['types'], note: '模型适配是最底下的一层' },
  {
    id: 'DEP-03', layer: 'store', allow: ['types', 'providers'],
    exceptions: [{ from: 'store/db.ts', to: 'services/config.ts', why: '数据目录在哪，只由开数据库的这一个文件问 config' }],
    note: '数据库层不许知道上面有谁',
  },
  { id: 'DEP-04', layer: 'security', allow: ['types', 'services'], note: '出站检查可以问 services 要策略，不许往上碰 kernel / api' },
  { id: 'DEP-05', layer: 'event', allow: ['types', 'store'], note: '事件层只负责落库与分发' },
  { id: 'DEP-06', layer: 'skill-runtime', deny: ['api', 'kernel', 'hooks', 'mcp', 'cli'], note: '技能运行时不许反向依赖主循环、接口层与命令行' },
  { id: 'DEP-07', layer: 'services', deny: ['api', 'hooks', 'mcp', 'cli'], note: '服务层不许知道接口层与命令行' },
  { id: 'DEP-08', layer: 'kernel', deny: ['api', 'mcp', 'cli'], note: '主循环不许反向依赖接口层与命令行' },
];

/** DEP-01：api/ 在最上面，只有这两个入口文件可以引用它 */
export const API_ENTRY_FILES = ['index.ts', 'embedded.ts'];
/** DEP-09（REG-62）：测试的统一前置 / 收尾文件在"测试设好环境变量之前"执行，import 到读环境变量的模块会把默认值提前钉死 */
export const SETUP_FILES = ['test-setup.ts', 'test-teardown.ts'];
export const SETUP_FILE_ALLOW = ['./security/address-resolver.js'];
const NODE_BUILTINS = new Set(builtinModules);

export interface DepFinding { file: string; line: number; rule: string; message: string }

// ─── 词法：抹掉注释与字符串字面量里的内容 ─────────────────────────────────

/** 字符串字面量里允许原样留下的字符：import 路径只由这些组成，留下它就不用再记一张对照表 */
const SAFE_IN_STRING = /[A-Za-z0-9_./@-]/;

/**
 * 逐字符走一遍，产出与原文等长的文本：注释整段变空格；字符串字面量里不属于 import 路径的字符变空格
 * （引号留着）。换行一律保留，所以抹掉之后每个字符还停在原来的行、原来的列。
 * 单引号 / 双引号的字符串不允许跨行：走到换行还没遇到结束引号，就当它已经结束（认不出正则字面量时的止损）。
 */
export function maskStringsAndComments(text: string): string {
  const out = text.split('');
  const blank = (i: number) => { if (out[i] !== '\n' && out[i] !== '\r') out[i] = ' '; };
  const mask = (i: number) => { if (!SAFE_IN_STRING.test(out[i])) blank(i); };
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    const d = text[i + 1];
    if (c === '/' && d === '/') { while (i < text.length && text[i] !== '\n') blank(i++); continue; }
    if (c === '/' && d === '*') { blank(i++); blank(i++); while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) blank(i++); blank(i++); blank(i++); continue; }
    if (c === '"' || c === "'" || c === '`') {
      const quote = c;
      i++;
      while (i < text.length && text[i] !== quote) {
        if (text[i] === '\n' && quote !== '`') break;   // 没闭合就到行尾为止
        if (text[i] === '\\') { mask(i++); if (i < text.length) mask(i++); continue; }
        mask(i++);
      }
      i++;
      continue;
    }
    i++;
  }
  return out.join('');
}

/** import 的三种写法（含 export … from 与副作用 import）；路径可以是相对的，也可以是包名 */
const IMPORT_RE = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s*)['"]([^'"\s]+)['"]/g;

// ─── 规则判定 ─────────────────────────────────────────────────────────────

const toPosix = (p: string) => p.split(sep).join('/');
const isTestFile = (rel: string) => /(^|\/)__tests__\//.test(rel) || /\.test\.[cm]?tsx?$/.test(rel);

/** 一个文件（相对 src/ 的路径）属于哪一层；直接放在 src/ 下的记作 @root */
function layerOfRel(rel: string): string {
  const parts = rel.split('/');
  return parts.length > 1 ? parts[0] : '@root';
}

/** 一条 import 违反了哪些规则（没有违反 → 空数组） */
function violations(fileRel: string, spec: string, targetRel: string | null): string[] {
  const fromLayer = layerOfRel(fileRel);
  const fileName = fileRel.split('/').pop() ?? fileRel;
  const toLayer = targetRel && targetRel.includes('/') ? targetRel.split('/')[0] : null;
  const hits: string[] = [];

  // DEP-01：api/ 只有入口能引用（同一层内部互相引用不算）
  if (toLayer === 'api' && fromLayer !== 'api' && !(fromLayer === '@root' && API_ENTRY_FILES.includes(fileName))) hits.push('DEP-01');

  // DEP-09：前置 / 收尾文件只许 Node 内置模块与地址解析器
  if (fromLayer === '@root' && SETUP_FILES.includes(fileName)) {
    const bare = spec.replace(/^node:/, '');
    if (!spec.startsWith('node:') && !NODE_BUILTINS.has(bare) && !SETUP_FILE_ALLOW.includes(spec)) hits.push('DEP-09');
  }

  const rule = LAYER_RULES.find(r => r.layer === fromLayer);
  if (rule && targetRel !== null && toLayer !== fromLayer) {
    const excepted = 'exceptions' in rule && (rule.exceptions ?? []).some(e => e.from === fileRel && e.to === targetRel);
    if ('allow' in rule) { if (!rule.allow.includes(toLayer!) && !excepted) hits.push(rule.id); }
    else if (rule.deny.includes(toLayer!)) hits.push(rule.id);
  }
  return hits;
}

function message(rule: string, fileRel: string, spec: string, targetRel: string | null): string {
  const fromLayer = layerOfRel(fileRel);
  const where = 'AGENTS.md「模块依赖方向」';
  if (rule === 'DEP-01') {
    return `${fromLayer === '@root' ? fileRel : fromLayer + '/'} 引用了 api/：接口层在最上面，只有入口文件（${API_ENTRY_FILES.map(f => `src/${f}`).join('、')}）可以引用它；底层要用接口层的东西，把公共部分往下沉 [DEP-01；${where}]`;
  }
  if (rule === 'DEP-09') {
    return `${fileRel} 引用了 ${spec}：统一前置 / 收尾文件只能引用 Node 内置模块与 security/address-resolver.ts——它在测试设好环境变量之前执行，import 到读环境变量的模块会把默认值提前钉死 [DEP-09；REG-62；${where}]`;
  }
  const r = LAYER_RULES.find(x => x.id === rule)!;
  const head = `${fromLayer}/ 引用了 ${targetRel}，${'allow' in r ? '不在"可以引用"之内' : '是明令不许引用的'}：${r.note}`;
  return `${head} [${rule}；${where}]`;
}

/** 检查一个文件：fileRel 是相对 packages/server/src/ 的路径，text 是源码 */
export function checkFile(fileRel: string, text: string): DepFinding[] {
  const findings: DepFinding[] = [];
  const masked = maskStringsAndComments(text);
  for (const m of masked.matchAll(IMPORT_RE)) {
    const spec = m[1];
    // 相对路径：解析到目标文件（.js → .ts：源码里写的是编译后的路径）。包名与 src/ 之外的文件：targetRel 为 null，
    // 分层规则不管，只有 DEP-09（前置 / 收尾文件的引用清单）会看
    const relativeSpec = /^\.{1,2}\//.test(spec);
    const joined = relativeSpec ? toPosix(join(dirname(fileRel), spec).replace(/\.js$/, '.ts').replace(/\.mjs$/, '.mts')) : '..';
    const targetRel = relativeSpec && joined !== '..' && !joined.startsWith('../') ? joined : null;
    for (const rule of violations(fileRel, spec, targetRel)) {
      const line = masked.slice(0, m.index).split('\n').length;
      findings.push({ file: fileRel, line, rule, message: message(rule, fileRel, spec, targetRel) });
    }
  }
  return findings;
}

function listSourceFiles(dir: string, acc: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '__tests__' || entry.name === 'node_modules' || entry.name === 'dist') continue;
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) listSourceFiles(abs, acc);
    else if (/\.[cm]?tsx?$/.test(entry.name) && !/\.d\.ts$/.test(entry.name) && !isTestFile(abs)) acc.push(abs);
  }
  return acc;
}

/** 会检查多少个文件（测试用它当前提：确实扫到了源码，而不是空目录） */
export function countScannedFiles(root: string = REPO_ROOT): number {
  return listSourceFiles(join(root, SERVER_SRC)).length;
}

/** 检查整个仓库的服务端源码；返回全部违规（空 = 全部符合） */
export function checkRepo(root: string = REPO_ROOT): DepFinding[] {
  const src = join(root, SERVER_SRC);
  const findings: DepFinding[] = [];
  for (const abs of listSourceFiles(src)) {
    const rel = toPosix(relative(src, abs));
    for (const f of checkFile(rel, readFileSync(abs, 'utf-8'))) findings.push({ ...f, file: toPosix(join(SERVER_SRC, f.file)) });
  }
  return findings.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
}

// ─── 命令行入口 ───────────────────────────────────────────────────────────

function main(): void {
  const findings = checkRepo();
  if (findings.length === 0) {
    console.log(`依赖方向：全部符合（检查了 ${countScannedFiles()} 个文件）`);
    return;
  }
  console.error(`依赖方向：发现 ${findings.length} 处违规`);
  for (const f of findings) console.error(`  ${f.file}:${f.line} ${f.message}`);
  process.exit(1);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
