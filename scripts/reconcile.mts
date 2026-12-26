/**
 * 对账与体检（2026-12-17）
 *
 * 把几条原本"靠记性"的规矩变成一条命令、CI 里的一个测试（packages/server/src/__tests__/docs-reconcile.test.ts）：
 *   1. 版本号：package.json（根 / server / web）↔ README 中英抬头 ↔ DEMO 中英抬头 ↔ 启动横幅 ↔ CHANGELOG 顶节
 *   2. 内置工具清单：README 中 / 英的表格 ↔ 标题里的个数 ↔ 概述里的个数（与源码的比对在测试里做——要起运行引擎）
 *   3. 技能数：磁盘上的技能目录 ↔ README 中 / 英清单的行数 ↔ 标题与概述里的个数 ↔ DEMO 里的个数
 *   4. 双语结构：README 中 ↔ 英、DEMO 中 ↔ 英的标题层级序列 / 表格数 / 代码块数
 *   5. 公开内容体检：密钥形态、本机私人路径、不该出现的词、不该提交的路径
 *   6. 测试数：README / DEMO / CONTRIBUTING 里的说法 ↔ docs/VERIFICATION.md 顶部的定义
 *   7. 模块依赖方向：AGENTS.md 里那张表 ↔ 源码里实际的 import（规则在 scripts/dep-rules.mts）
 *   8. 平台默认预算：代码里的唯一定义（PLATFORM_DEFAULT_BUDGET）↔ README、.env.example、设置页提示里的说法
 *   9. 错题集：索引表 ↔ 正文 ↔ 锚点；新条目必带「对应测试」「覆盖缺口」
 *
 * 为什么要有它：上一版收尾时 README 抬头还是上一个版本号、内置工具清单少一个、技能数四处打架——
 * 都是"改了实现、没人回头改声明，也没有脚本去对"。中英两份文档同步同理。
 *
 * 公开内容体检里的"不该出现的词"只存 SHA-256 摘要（BLOCKED_WORD_DIGESTS）：脚本本身可以公开，
 * 被屏蔽的词不会因为写在脚本里而再出现一次。要加条目：
 *   npx tsx scripts/reconcile.mts --digest "词"
 * 把打印出来的摘要追加进数组即可。检查结果只报"文件 + 行号 + 类别"，不回显命中的内容。
 *
 * 用法：
 *   npx tsx scripts/reconcile.mts        全部跑一遍；有问题时退出码 1
 */
import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { join, dirname, resolve, extname, relative } from 'node:path';
import { execFileSync } from 'node:child_process';
import * as nodeCrypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { checkRepo } from './dep-rules.mts';
import { SECRET_SHAPE_RULES, TEST_FILE as TEST_FILE_RE } from '../packages/server/src/security/secret-shapes.ts';

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** SHA-256（十六进制）。Node 21.7+ 有一次成型的 `crypto.hash`（更快）；更早的版本退回 createHash */
const oneShotHash: ((algorithm: string, data: string, encoding: 'hex') => string) | undefined = (nodeCrypto as any).hash;
export const sha256Hex = (text: string): string =>
  oneShotHash ? oneShotHash('sha256', text, 'hex') : nodeCrypto.createHash('sha256').update(text, 'utf-8').digest('hex');

// ─── 1. 版本号 ─────────────────────────────────────────────────────────────

export interface VersionClaim { where: string; version: string | null }

/** 应用版本号出现的全部位置（sdk / progress 两个包各有自己的版本线，不在此列） */
export function versionClaims(root: string = REPO_ROOT): VersionClaim[] {
  const pkg = (rel: string): VersionClaim => {
    const raw = JSON.parse(readFileSync(join(root, rel), 'utf-8')).version;
    return { where: rel, version: typeof raw === 'string' ? raw : null };
  };
  const docHead = (rel: string): VersionClaim => {
    const head = readFileSync(join(root, rel), 'utf-8').split(/\r?\n/).slice(0, 15).join('\n');
    const m = /v(\d+\.\d+\.\d+)/.exec(head);
    return { where: `${rel} 抬头`, version: m ? m[1] : null };
  };
  const banner = /版本:\s*(\d+\.\d+\.\d+)/.exec(readFileSync(join(root, 'packages/server/src/index.ts'), 'utf-8'));
  const changelog = /^##\s+(\d+\.\d+\.\d+)\s/m.exec(readFileSync(join(root, 'CHANGELOG.md'), 'utf-8'));
  return [
    pkg('package.json'),
    pkg('packages/server/package.json'),
    pkg('packages/web/package.json'),
    docHead('README.md'),
    docHead('README.en.md'),
    docHead('DEMO.md'),
    docHead('DEMO.en.md'),
    { where: 'packages/server/src/index.ts 启动横幅', version: banner ? banner[1] : null },
    { where: 'CHANGELOG.md 顶节', version: changelog ? changelog[1] : null },
  ];
}

// ─── 2 / 3. 清单解析 ───────────────────────────────────────────────────────

export interface DocList { names: string[]; claimedCount: number | null }

const HEADING = /^(#+)\s+/;

/** 从一个"清单标题"往下读表格，直到同级或更高级的标题为止；收第一列里的反引号名字 */
function parseListUnder(markdown: string, headingRe: RegExp): DocList {
  const lines = markdown.split(/\r?\n/);
  const start = lines.findIndex(l => headingRe.test(l));
  if (start < 0) return { names: [], claimedCount: null };
  const level = HEADING.exec(lines[start])![1].length;
  const count = /\d+/.exec(lines[start]);
  const names: string[] = [];
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    const h = HEADING.exec(line);
    if (h && h[1].length <= level) break;
    if (!line.trimStart().startsWith('|')) continue;
    const firstCell = line.split('|')[1] ?? '';
    if (/^\s*:?-{2,}/.test(firstCell) || /^\s*(?:工具|Tool|Skill)\s*$/.test(firstCell)) continue;
    for (const m of firstCell.matchAll(/`([^`]+)`/g)) names.push(m[1].trim());
  }
  return { names, claimedCount: count ? Number(count[0]) : null };
}

/** README 里的"内置工具清单（N 个）"/"Built-in Tools (N)" */
export function parseBuiltinToolTable(markdown: string): DocList {
  return parseListUnder(markdown, /^##\s+(?:内置工具清单|Built-in[ -]Tools?)\s*[（(][^）)]*[）)]/i);
}

/** README 里的"内置 Skill 清单（N 个）"/"内置技能（N）"/"Built-in Skills (N)" */
export function parseSkillList(markdown: string): DocList {
  return parseListUnder(markdown, /^###\s+(?:内置\s*Skill\s*清单|内置技能|Built-in[ -]Skills?)\s*[（(][^）)]*[）)]/i);
}

/** git 索引里的技能清单文件（skills/<名字>/SKILL.md）；不在 git 仓库里时返回 null */
function trackedSkillManifests(root: string): Set<string> | null {
  try {
    const out = execFileSync('git', ['ls-files', '--cached', '-z', '--', 'skills'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return new Set(out.split('\0').filter(Boolean));
  } catch {
    return null;
  }
}

/**
 * 磁盘上随仓库发布的内置技能：skills/ 下一级目录里带 SKILL.md、且这份清单在 git 索引里的。
 * 服务直接跑在仓库里时，运行时新建的技能也会落在 skills/ 下——没加进仓库的不算（README 的清单对的是"随仓库发布"）。
 * 不在 git 仓库里（比如下载的压缩包）：退回"全部带清单的目录"。
 * 不能拿清单里的 source 判断：随仓库发布的技能里也有写着 source: user 的。
 */
export function listSkillDirs(root: string = REPO_ROOT): string[] {
  const dir = join(root, 'skills');
  const tracked = trackedSkillManifests(root);
  return readdirSync(dir, { withFileTypes: true })
    .filter(e => e.isDirectory() && !e.name.startsWith('.') && existsSync(join(dir, e.name, 'SKILL.md')))
    .filter(e => tracked === null || tracked.has(`skills/${e.name}/SKILL.md`))
    .map(e => e.name)
    .sort();
}

/** 正文里"多少个内置工具 / 多少个技能"的说法（去重） */
export function countClaims(text: string): { builtinTools: number[]; skills: number[] } {
  const builtinTools = new Set<number>();
  const skills = new Set<number>();
  for (const m of text.matchAll(/(\d+)\s*个(?:内置)?工具/g)) builtinTools.add(Number(m[1]));
  for (const m of text.matchAll(/(\d+)\s+built-in tools/gi)) builtinTools.add(Number(m[1]));
  for (const m of text.matchAll(/(\d+)\s*个技能/g)) skills.add(Number(m[1]));
  for (const m of text.matchAll(/(\d+)-skill\b/gi)) skills.add(Number(m[1]));
  for (const m of text.matchAll(/(\d+)\s+skills\b/gi)) skills.add(Number(m[1]));
  for (const m of text.matchAll(/Skills?\s*[（(](\d+)[）)]/g)) skills.add(Number(m[1]));
  return { builtinTools: [...builtinTools], skills: [...skills] };
}

// ─── 4. 双语结构 ───────────────────────────────────────────────────────────

export interface DocShape { headings: number[]; tables: number; codeBlocks: number }

/**
 * 一份文档的"骨架"：标题层级序列、表格个数、代码块个数（不看文字）。
 * 中英两份文档的骨架应当一致——少一节、少一张表，就是没同步。
 */
export function docShape(markdown: string): DocShape {
  const headings: number[] = [];
  let tables = 0;
  let codeBlocks = 0;
  let inCode = false;
  for (const line of markdown.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) {
      if (!inCode) codeBlocks++;
      inCode = !inCode;
      continue;
    }
    if (inCode) continue;
    const h = HEADING.exec(line);
    if (h) headings.push(h[1].length);
    if (line.includes('|') && /^\s*\|?\s*:?-{3,}/.test(line) && !/[^\s|:\-]/.test(line)) tables++;
  }
  return { headings, tables, codeBlocks };
}

/** 两份文档骨架的差异说明；一致时返回 null */
export function shapeDifference(a: DocShape, b: DocShape, nameA = '中文版', nameB = '英文版'): string | null {
  const diffs: string[] = [];
  if (a.headings.length !== b.headings.length) diffs.push(`标题数 ${a.headings.length} ↔ ${b.headings.length}`);
  for (let i = 0; i < Math.min(a.headings.length, b.headings.length); i++) {
    if (a.headings[i] !== b.headings[i]) { diffs.push(`第 ${i + 1} 个标题的层级 ${a.headings[i]} ↔ ${b.headings[i]}`); break; }
  }
  if (a.tables !== b.tables) diffs.push(`表格数 ${a.tables} ↔ ${b.tables}`);
  if (a.codeBlocks !== b.codeBlocks) diffs.push(`代码块数 ${a.codeBlocks} ↔ ${b.codeBlocks}`);
  return diffs.length ? `${nameA} 与 ${nameB} 的结构不一致：${diffs.join('；')}（左边 ↔ 右边）` : null;
}

// ─── 5. 公开内容体检 ───────────────────────────────────────────────────────

export interface PublicFinding { file: string; line: number; category: string }

/**
 * 形态类规则：按样子就能判定的。
 * 密钥那一半在 packages/server/src/security/secret-shapes.ts（与技能导入拒收同源，2026-12-25）；这里只加"带具体用户名的本机路径"。
 */
const SHAPE_RULES: ReadonlyArray<readonly [category: string, re: RegExp]> = [
  ...SECRET_SHAPE_RULES,
  ['带具体用户名的本机路径', /[A-Za-z]:[\\/]Users[\\/](?!(?:public|default|you|your|<|name|username|user)\b)[^\\/\s"'`|)<>]+[\\/]/i],
];

/**
 * 不该出现的词——只存摘要。覆盖三类：只属于个人语境的用途表述、外部同类产品的名字、
 * 私人项目 / 目录的名字。`--digest "词"` 生成。
 */
export const BLOCKED_WORD_DIGESTS: readonly string[] = [
  '205f3859abe469be388577ef8118a33bebb96430b7c792b7eb6afed36007ea80',
  'f1623d83554d6dd102d42f1e22c248de81456cb0d44255e40d945eddd6196621',
  '05e01a30c649fea1aafce6cbadd92d19b3c1af75eee4c94060b46463dbe13d66',
  'fe15bcacc4da5bbb2b98eb61a05ed134bdafb47e8a1ab8b8f76c28f49b3f04f6',
  '3b6b8c24d30f8f11cd1063be67eff911cdc91d4f69b11700bc6340a8c14f0388',
  '92c66a57eee176b12d28fd5cb479dfd8c091f4eccb3c0d4daa7e8f7dd1702c24',
  '6c4c2351e42e4acd7f2126e04738afc71b8e21daa97d5a7ad3500e6b8ba8e787',
  '901599978161c467b6b2eca975943fbd03d080b3cc4aa14685ed85006617fff8',
  'c6f16d22ec1a62a390ffd9cfce2702dd6d3ed734c5533b136a5e2081031f614c',
  '958ea452285710516fa98833f7ff6086ca08bcfffc573da2d6550de8b7f96fab',
  '02540942346fdfbf21a94f8b823af2ae315f20cb71721c2cc6e205097d560840',
  '320dc1c2c337e7ef3415e7d56d46b035bf6e0f6639c9691f95590b9cf9e70bc0',
  '1f8391309eced6b3347b050c6935d0c32c9bd6bad5d03d330e624304bbc101df',
  '14143a0020836bd35949bb630f14cec3c81dac96047bb6ee74b0f5609f54db8d',
  '08fcf00abeba87664c7f3c3d4d05351a7816e0a31a7f95e6c8b6c266407982aa',
  '93c596102a73df8c92166573b0bea09d88d7b19f7ba615aa962f3579c0748caf',
  '45c849714eed79ed50fe3922aa4fe97b6debc59c784ffa1416b198d5d22275ea',
  'e46f8646b9b49b306f7b37e6ca0c8bfa3b37452a5510c026475c32c1e531e207',
  '4cd37c7e0fef6b892b82a371c134ed0ba8355dd807683f1ca5bf1d60dfe3e8de',
  'cf0e4b2b14453ad911bd9f7d0284a9e7360ea76185f0592ef56233eb8e580a85',
  'd4d7ff73ad751fa5d52ba2b217edecb39da6c42bf4182ce32feeae8d4f65dd02',
  '2c68ae4b827c4fadbc7f6641507c249f3a7b4011e66b34557c0ac0737617afe9',
  '7c3223ab87be4b8dd16b6462c0eb305df900ea0eb082d5783677e9ce5a701db6',
  'd24a932f931543d4c1b92ef344bad47949a821f3cab028cc30cdae5b303413be',
  '62f8e1ec095e1857446d403d1431007de8813aea9553a56ccd4552a131b1f297',
  'a0eb257efb60855a925f3aceb3168441028f9930be3ef09de012e73ebda58d35',
  '79d51394bd7e8dbfbd0aa15445c9c78970739ea24c295c2642b97050ced20f06',
  '96a4bc2602655473120fcc571ee3d8cfe5f8801f8038ccc06323d305e323331c',
  '27dd1c50fb4aa23cc12f539999548cc2fe6790522ec5836f551cba98e747f702',
  '141de3607294359efa20824d76e730c9664ad02074e0531cbc79e4400b02be6a',
  '580683fe55eb0ca01e47ba0891edbfb9d5947c1a370e110fab3568c999e457cd',
  'c43355702e1060bfc9376e81ea2cd50047fdf037f1701a901b06691c815ef876',
  'b159d6b0709474962d2f3746d75665744adf4f557eab580900207d2f86d9c153',
  '9d2fb6404c1be89256562b71aa5aca912b45007aeddbb419b6c6b60846218619',
  '5d0c0ab127fdea24d94e7e3326b6ceb965ab82ad897f9de1bd6b1a9a23f87578',
  'de85c72a1f4d833ccba2a3566f416d110cccee017a76faf02e29c7da3761e007',
  '8e56c89a384ea1a0abd236bf22aab3b805aea7f851ec4eb87f3dcc1e833aa7d4',
  'a625159d18da57180b7215e56c4ca20cabf8bcd9b7030c8c460aeed7b5588c6c',
  '3e6b25ccb929eafab43658c0e60478a08f7635fbecebf8a9b6b7d27f515f81cc',
  '595d991bf42db67418ad73ecfa3df38e68d68b44c847b9379194423a684f7647',
  'b31855ad454931148cec78798a53e55327fc2edb391fda9594eeab218b66d5bd',
  '3b8869394641afe3a15a9c4b3c27d7075c44ae76efe6745d910734951b8e28ea',
  '59c16d1a90aecdab5360d1ef49d7dbd4d6eee6acf8d6da46c01f80463c45ecee',
  '24fcb48747ac8af85e3f2a5a2c4bd58ca2fab8d77747ccee52d9de87ec6f1a3c',
  '8cee782dfa4d57c984ec3b08761efb7b82efe379331f2433a1fe23c53421a3f0',
  'a7db0d66f380815c6525415e007983b1ea53535caa1928cb3016264d616fbf84',
  '7766409de4088c12580662ccb6297fac5fe74860bf4ae6970d9b7dc52ae8a005',
  'cfb276a3c8e42e4a5e39600ba205fa25e80531a95dfdbd8582a7ecaffe4d7e7c',
  'ebd0b5fd4375a497dcd06fc4b28c5d8bd6850e2a18a4602e6456862560dab303',
  '690bd703600954dca60f0bcd2d6780f41be51df796b31cecbf4009b1a044ab42',
  'cc9dff75fea6d0768d84634304f9e203ff58c1d2bd0fe18921c994396e1ec2d0',
  '01feef181e9b01f2ba1b89445925bee5b1bc95cd417f14b0d26caee514f3f89c',
  '687788da7fcb2d72db0e31ce240a87a99d6ad65d269910fcc7905a8026199388',
];

/** 摘要的算法：小写、连字符与下划线视作空格、空白折叠 */
export function digestOfWord(word: string): string {
  const normalized = word.toLowerCase().replace(/[_\-]+/g, ' ').replace(/\s+/g, ' ').trim();
  return sha256Hex(normalized);
}

/**
 * 一行文本里所有可能与屏蔽词对应的候选：
 *   · 英文：每个单词、相邻两词（带空格；连字符与下划线在取词时已经被当作分隔符）
 *   · 中文：连续汉字段里的 2–4 字片段
 * 不做"去掉分隔符连起来"的匹配：`open` 和 `code` 挨在一起（"open() …, code: …"）会拼出别人的产品名，
 * 这类误报会让检查失去可信度。代价是"多词名字不带任何分隔符连着写"的变体认不出来。
 */
function* candidates(line: string): Generator<string> {
  const words = line.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  for (let i = 0; i < words.length; i++) {
    yield words[i];
    if (i + 1 < words.length) yield `${words[i]} ${words[i + 1]}`;
  }
  for (const run of line.match(/[\u4e00-\u9fff]+/g) ?? []) {
    for (let n = 2; n <= 4; n++) {
      for (let i = 0; i + n <= run.length; i++) yield run.slice(i, i + n);
    }
  }
}

/** 不该提交的路径（按样子判定） */
const BAD_PATH_RULES: ReadonlyArray<readonly [category: string, re: RegExp]> = [
  ['本地数据目录', /(^|\/)data\//],
  ['本地环境变量文件（.env.example 这类模板除外）', /(^|\/)\.env(?:\.(?!(?:example|sample|template)$)\S+)?$/],
  ['工具的本地配置 / 备份目录', /(^|\/)\.(?!github\/)[a-z]+\//],
  ['二进制文档 / 密钥文件', /\.(?:docx|pdf|pem|key|p12|db|sqlite)$/i],
];

/**
 * 形态类规则不查测试文件：测试里要有"长得像密钥的假值"才能测掩码与拦截。
 * 它们照样过"词"的检查——真密钥不会因为待在测试里就不算密钥，所以测试里的假值要明显是假的。
 * （什么叫测试文件，与技能导入用的是同一个判法：security/secret-shapes.ts 的 TEST_FILE）
 */
const TEST_FILE: RegExp = TEST_FILE_RE;

const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.pdf', '.docx', '.xlsx', '.pptx', '.zip', '.gz', '.tgz',
  '.ttf', '.otf', '.woff', '.woff2', '.eot', '.mp3', '.mp4', '.wav', '.exe', '.dll', '.node', '.pyd', '.so', '.class',
]);
/** 这些文件不查"词"：依赖名、锁定文件里的包名不是我们写的 */
const WORD_CHECK_SKIP = new Set(['package-lock.json']);

/** 仓库里将进入提交的文件：已跟踪 + 未跟踪且未被忽略的 */
export function listRepoFiles(root: string = REPO_ROOT): string[] {
  const out = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], { cwd: root, encoding: 'utf8' });
  return out.split('\0').filter(Boolean).sort();
}

function isTextFile(abs: string): boolean {
  if (BINARY_EXTENSIONS.has(extname(abs).toLowerCase())) return false;
  const fd = readFileSync(abs);
  for (let i = 0; i < Math.min(fd.length, 8000); i++) if (fd[i] === 0) return false;
  return true;
}

/**
 * 公开内容体检。只报"文件 + 行号 + 类别"，绝不回显命中的内容。
 * 体检结果应当是空的；非空就是有东西不该进公开仓库。
 */
export function checkPublicContent(files: readonly string[], root: string = REPO_ROOT, digests: readonly string[] = BLOCKED_WORD_DIGESTS): PublicFinding[] {
  const findings: PublicFinding[] = [];
  const blocked = new Set(digests);
  // 同一个候选（"的时"这类片段会重复出现成千上万次）只算一次摘要——否则全仓库要算几百万次 SHA-256
  const verdicts = new Map<string, boolean>();
  const isBlocked = (candidate: string): boolean => {
    const known = verdicts.get(candidate);
    if (known !== undefined) return known;
    const hit = blocked.has(sha256Hex(candidate));
    verdicts.set(candidate, hit);
    return hit;
  };
  for (const rel of files) {
    for (const [category, re] of BAD_PATH_RULES) if (re.test(rel)) findings.push({ file: rel, line: 0, category });
    const abs = join(root, rel);
    if (!existsSync(abs) || !statSync(abs).isFile() || !isTextFile(abs)) continue;
    const lines = readFileSync(abs, 'utf-8').split(/\r?\n/);
    const skipWords = WORD_CHECK_SKIP.has(rel);
    const skipShapes = TEST_FILE.test(rel);
    lines.forEach((text, index) => {
      if (!skipShapes) {
        for (const [category, re] of SHAPE_RULES) if (re.test(text)) findings.push({ file: rel, line: index + 1, category });
      }
      if (skipWords || blocked.size === 0) return;
      for (const c of candidates(text)) {
        if (isBlocked(c)) {
          findings.push({ file: rel, line: index + 1, category: '不该出现的词' });
          break;   // 一行只报一次
        }
      }
    });
  }
  return findings;
}

// ─── 6. 测试数 ─────────────────────────────────────────────────────────────

export interface TestCounts { server: number | null; progress: number | null; web: number | null }

/**
 * 测试数的唯一定义：docs/VERIFICATION.md 最上面一节"跑了什么"表里的三行。
 * README 等处的数字都照着它查。为什么不在这里直接数测试文件：数出来的是"现在有多少条"，
 * 而文档该写的是"最近一次完整跑过、运行器报告了多少条"——加了用例还没跑全的时候，两者不一样。
 */
export function declaredTestCounts(verificationMd: string): TestCounts {
  const top = verificationMd.split(/^## /m).slice(0, 2).join('');   // 抬头 + 第一节
  const row = (label: string): number | null => {
    const m = new RegExp(`^\\|\\s*${label}\\s*\\|\\s*(\\d+)\\s*条`, 'm').exec(top);
    return m ? Number(m[1]) : null;
  };
  return {
    server: row('单元\\s*/\\s*集成测试（服务端）'),
    progress: row('进度协议包'),
    web: row('前端'),
  };
}

/** 一份文档里的测试数说法（去重）。只看带"用例 / cases / Vitest"的行——否则"后端 3001 + 前端 5173"会被当成测试数 */
export function testCountClaims(markdown: string): { server: number[]; web: number[] } {
  const server = new Set<number>();
  const web = new Set<number>();
  for (const line of markdown.split(/\r?\n/)) {
    if (!/用例|cases\b|Vitest/.test(line)) continue;
    for (const m of line.matchAll(/(\d+)\s*个?\s*用例/g)) server.add(Number(m[1]));
    for (const m of line.matchAll(/前端\s*(\d+)/g)) web.add(Number(m[1]));
    for (const m of line.matchAll(/(\d+)\s*个?\s*[（(]\s*前端\s*[）)]/g)) web.add(Number(m[1]));
    for (const m of line.matchAll(/(\d+)\s+cases\b/g)) server.add(Number(m[1]));
    for (const m of line.matchAll(/[+＋]\s*(\d+)\s+web\b/g)) web.add(Number(m[1]));
    for (const m of line.matchAll(/(\d+)\s*[（(]\s*web\s*[）)]/g)) web.add(Number(m[1]));
  }
  return { server: [...server], web: [...web] };
}

/** 测试数：文档里的说法 ↔ 验证记录顶部的定义。每处不一致报一条，写明"哪里写了多少、定义是多少" */
export function testCountProblems(docs: Record<string, string>, verificationMd: string): ReconcileProblem[] {
  const declared = declaredTestCounts(verificationMd);
  const missing = (Object.entries(declared) as Array<[keyof TestCounts, number | null]>).filter(([, n]) => n === null).map(([k]) => k);
  if (missing.length) {
    return [{ check: '测试数（定义）', detail: `docs/VERIFICATION.md 顶部一节的"跑了什么"表里没找到：${missing.join('、')}（要写成"| 前端 | 137 条全绿 |"这样）` }];
  }
  const problems: ReconcileProblem[] = [];
  for (const [name, text] of Object.entries(docs)) {
    const claims = testCountClaims(text);
    for (const n of claims.server) if (n !== declared.server) problems.push({ check: '测试数（服务端）', detail: `${name} 里写 ${n}，验证记录是 ${declared.server}` });
    for (const n of claims.web) if (n !== declared.web) problems.push({ check: '测试数（前端）', detail: `${name} 里写 ${n}，验证记录是 ${declared.web}` });
  }
  return problems;
}

// ─── 7. 平台默认预算 ───────────────────────────────────────────────────────

export interface Budget { steps: number; tokens: number }

/** 代码里的默认预算：packages/server/src/services/config.ts 的 PLATFORM_DEFAULT_BUDGET。全仓库只有这一个定义 */
export function platformDefaultBudget(configTs: string): Budget | null {
  const m = /PLATFORM_DEFAULT_BUDGET\s*=\s*\{\s*steps:\s*([\d_]+)\s*,\s*tokens:\s*([\d_]+)\s*\}/.exec(configTs);
  if (!m) return null;
  const num = (s: string) => Number(s.replace(/_/g, ''));
  return { steps: num(m[1]), tokens: num(m[2]) };
}

/**
 * 一段文本里的"默认预算"说法（去重）。只认下面几种写法，文档与界面提示统一用这几种——换个写法对账就认不出来：
 *   中文  "默认 200 步"  "默认 1000 万 token"  "默认：200 步 / 1000 万 token"
 *   英文  "default 200 steps"  "defaults to 200 steps / 10M tokens"  "default 10M tokens"
 *   模板  "# RUN_MAX_STEPS=200"  "# RUN_MAX_TOKENS=10000000"
 */
export function budgetClaims(text: string): { steps: number[]; tokens: number[] } {
  const steps = new Set<number>();
  const tokens = new Set<number>();
  for (const m of text.matchAll(/默认[：:]?\s*(\d+)\s*步(?:\s*[/／]\s*(\d+)\s*万\s*token)?/g)) {
    steps.add(Number(m[1]));
    if (m[2]) tokens.add(Number(m[2]) * 10_000);
  }
  for (const m of text.matchAll(/默认[：:]?\s*(\d+)\s*万\s*token/g)) tokens.add(Number(m[1]) * 10_000);
  for (const m of text.matchAll(/default(?:s)?(?:\s+to)?[：:]?\s*(\d+)\s+steps(?:\s*[/／]\s*(\d+)\s*M\s+tokens)?/gi)) {
    steps.add(Number(m[1]));
    if (m[2]) tokens.add(Number(m[2]) * 1_000_000);
  }
  for (const m of text.matchAll(/default(?:s)?(?:\s+to)?[：:]?\s*(\d+)\s*M\s+tokens/gi)) tokens.add(Number(m[1]) * 1_000_000);
  for (const m of text.matchAll(/RUN_MAX_STEPS=(\d+)/g)) steps.add(Number(m[1]));
  for (const m of text.matchAll(/RUN_MAX_TOKENS=(\d+)/g)) tokens.add(Number(m[1]));
  return { steps: [...steps], tokens: [...tokens] };
}

/** 平台默认预算：文档 / 模板 / 界面提示里的说法 ↔ 代码里的定义。每处不一致报一条 */
export function budgetProblems(sources: Record<string, string>, configTs: string): ReconcileProblem[] {
  const truth = platformDefaultBudget(configTs);
  if (!truth) return [{ check: '默认预算（定义）', detail: 'packages/server/src/services/config.ts 里没找到 PLATFORM_DEFAULT_BUDGET = { steps: …, tokens: … }' }];
  const problems: ReconcileProblem[] = [];
  const fmt = (tokens: number) => (tokens % 1_000_000 === 0 ? `${tokens / 1_000_000}M` : String(tokens));
  for (const [name, text] of Object.entries(sources)) {
    const claims = budgetClaims(text);
    for (const n of claims.steps) if (n !== truth.steps) problems.push({ check: '默认预算（步数）', detail: `${name} 里写 ${n} 步，代码定义是 ${truth.steps} 步` });
    for (const n of claims.tokens) if (n !== truth.tokens) problems.push({ check: '默认预算（token）', detail: `${name} 里写 ${fmt(n)} token，代码定义是 ${fmt(truth.tokens)} token` });
  }
  return problems;
}

// ─── 8. 错题集 ─────────────────────────────────────────────────────────────

/** 从这一条起（含），错题集的每一条都要带「对应测试」与「覆盖缺口」两行（2026-12-25） */
export const REGRESSION_FIELDS_FROM = 73;

export interface RegressionSection {
  number: number;
  /** 正文前有没有目录用的锚点（没有它，索引里指向这一条的链接就是坏的） */
  anchored: boolean;
  /** 「对应测试」行里引用的文件 */
  testPaths: string[];
  /** 有没有「覆盖缺口」行 */
  hasGaps: boolean;
}

/** 错题集的结构：正文各节（编号 / 锚点 / 两个字段）、索引行里的编号、锚点里的编号 */
export function parseRegressions(markdown: string): { sections: RegressionSection[]; indexed: number[]; anchors: number[] } {
  const sections: RegressionSection[] = [];
  const indexed: number[] = [];
  const anchors: number[] = [];
  let current: RegressionSection | null = null;
  for (const line of markdown.split(/\r?\n/)) {
    const anchor = /<a name="reg-(\d+)"><\/a>/.exec(line);
    if (anchor) anchors.push(Number(anchor[1]));
    const row = /^\|\s*\[REG-(\d+)\]\(#reg-\d+\)/.exec(line);
    if (row) indexed.push(Number(row[1]));
    const heading = /^## REG-(\d+)\b/.exec(line);
    if (heading) {
      current = { number: Number(heading[1]), anchored: false, testPaths: [], hasGaps: false };
      sections.push(current);
      continue;
    }
    if (/^## /.test(line)) current = null;      // 别的二级标题（雷区地图）开始：错题集正文结束
    if (!current) continue;
    if (/^\*\*对应测试\*\*：/.test(line)) {
      // 反引号里是文件路径，后面可以跟一个说明；只认带目录分隔符的
      for (const m of line.matchAll(/`([^`]+)`/g)) if (m[1].includes('/')) current.testPaths.push(m[1].trim().split(/\s+/)[0]);
    }
    if (/^\*\*覆盖缺口\*\*：/.test(line)) current.hasGaps = true;
  }
  for (const s of sections) s.anchored = anchors.includes(s.number);
  return { sections, indexed, anchors };
}

/**
 * 错题集的三处对账：索引表 ↔ 正文各节 ↔ 锚点；从 REGRESSION_FIELDS_FROM 起，
 * 每条都要有「对应测试」（引用真实存在的测试文件，用上面公开内容体检那套"什么算测试文件"的判法）与「覆盖缺口」（没有缺口就写「无」）。
 */
export function regressionProblems(markdown: string, root: string = REPO_ROOT, from: number = REGRESSION_FIELDS_FROM): ReconcileProblem[] {
  const problems: ReconcileProblem[] = [];
  const { sections, indexed, anchors } = parseRegressions(markdown);
  const numbers = sections.map(s => s.number);
  const duplicates = (xs: number[]) => [...new Set(xs.filter((x, i) => xs.indexOf(x) !== i))];
  for (const n of duplicates(numbers)) problems.push({ check: '错题集（正文重复）', detail: `REG-${n} 在正文里出现了两次` });
  for (const n of duplicates(indexed)) problems.push({ check: '错题集（索引重复）', detail: `REG-${n} 在索引表里出现了两次` });
  for (const s of sections) {
    const id = `REG-${s.number}`;
    if (!indexed.includes(s.number)) problems.push({ check: '错题集（缺索引）', detail: `${id} 有正文，索引表里没有这一行` });
    if (!s.anchored) problems.push({ check: '错题集（缺锚点）', detail: `${id} 正文前没有 <a name="reg-${s.number}"></a>，索引里指向它的链接是坏的` });
    if (s.number < from) continue;
    if (s.testPaths.length === 0) problems.push({ check: '错题集（对应测试）', detail: `${id} 缺「**对应测试**：」行，或行里没有引用测试文件` });
    for (const p of s.testPaths) {
      if (!TEST_FILE.test(p)) problems.push({ check: '错题集（对应测试）', detail: `${id} 引用的 ${p} 不是测试文件` });
      else if (!existsSync(join(root, p))) problems.push({ check: '错题集（对应测试）', detail: `${id} 引用的 ${p} 不存在` });
    }
    if (!s.hasGaps) problems.push({ check: '错题集（覆盖缺口）', detail: `${id} 缺「**覆盖缺口**：」行（没有缺口就写「无」）` });
  }
  for (const n of indexed) if (!numbers.includes(n)) problems.push({ check: '错题集（索引孤儿）', detail: `REG-${n} 在索引表里，正文里没有这一节` });
  for (const n of anchors) if (!numbers.includes(n)) problems.push({ check: '错题集（锚点孤儿）', detail: `锚点 reg-${n} 后面没有对应的正文` });
  return problems;
}

// ─── 汇总 ─────────────────────────────────────────────────────────────────

export interface ReconcileProblem { check: string; detail: string }

/** 会写"默认预算"的位置：README 中英、环境变量模板、使用说明、设置页的中英提示 */
const BUDGET_SOURCES = [
  'README.md', 'README.en.md', '.env.example', 'USE.md',
  'packages/web/src/i18n/zh.settings.ts', 'packages/web/src/i18n/en.settings.ts',
] as const;

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  const sa = [...a].sort();
  const sb = [...b].sort();
  return sa.length === sb.length && sa.every((x, i) => x === sb[i]);
}

/** 把全部检查跑一遍；返回问题清单（空 = 全部对得上） */
export function runReconcile(root: string = REPO_ROOT): ReconcileProblem[] {
  const problems: ReconcileProblem[] = [];
  const read = (rel: string) => readFileSync(join(root, rel), 'utf-8');

  // 1. 版本号
  const versions = versionClaims(root);
  const versionValues = new Set(versions.map(v => v.version));
  if (versionValues.size !== 1 || versionValues.has(null)) {
    problems.push({ check: '版本号', detail: versions.map(v => `${v.where} = ${v.version ?? '（没找到）'}`).join('；') });
  }

  // 2 / 3. 清单与个数
  const docs: Record<string, string> = { 'README.md': read('README.md'), 'README.en.md': read('README.en.md'), 'DEMO.md': read('DEMO.md'), 'DEMO.en.md': read('DEMO.en.md') };
  const toolZh = parseBuiltinToolTable(docs['README.md']);
  const toolEn = parseBuiltinToolTable(docs['README.en.md']);
  if (!sameSet(toolZh.names, toolEn.names)) {
    problems.push({ check: '内置工具清单（中英）', detail: `中文 ${toolZh.names.length} 个 / 英文 ${toolEn.names.length} 个，或内容不同` });
  }
  if (toolZh.claimedCount !== null && toolZh.claimedCount !== toolZh.names.length) {
    problems.push({ check: '内置工具清单（标题个数）', detail: `标题写 ${toolZh.claimedCount} 个，表格实际 ${toolZh.names.length} 个` });
  }
  if (toolEn.claimedCount !== null && toolEn.claimedCount !== toolEn.names.length) {
    problems.push({ check: '内置工具清单（英文）标题里的个数', detail: `标题写 ${toolEn.claimedCount} 个，表格实际 ${toolEn.names.length} 个` });
  }
  const skillDirs = listSkillDirs(root);
  const skillZh = parseSkillList(docs['README.md']);
  const skillEn = parseSkillList(docs['README.en.md']);
  if (!sameSet(skillDirs, skillZh.names)) {
    problems.push({ check: '内置技能清单（中文）', detail: `磁盘 ${skillDirs.length} 个 / 清单 ${skillZh.names.length} 个，或内容不同` });
  }
  if (!sameSet(skillDirs, skillEn.names)) {
    problems.push({ check: '内置技能清单（英文）', detail: `磁盘 ${skillDirs.length} 个 / 清单 ${skillEn.names.length} 个，或内容不同` });
  }
  for (const [list, label] of [[skillZh, '内置技能清单（中文）'], [skillEn, '内置技能清单（英文）']] as const) {
    if (list.claimedCount !== null && list.claimedCount !== list.names.length) {
      problems.push({ check: `${label}标题里的个数`, detail: `标题写 ${list.claimedCount} 个，清单实际 ${list.names.length} 个` });
    }
  }
  for (const [name, text] of Object.entries(docs)) {
    const claims = countClaims(text);
    for (const n of claims.builtinTools) {
      if (n !== toolZh.names.length) problems.push({ check: '内置工具数', detail: `${name} 里写 ${n}，README 清单实际 ${toolZh.names.length}` });
    }
    for (const n of claims.skills) {
      if (n !== skillDirs.length) problems.push({ check: '技能数', detail: `${name} 里写 ${n}，磁盘实际 ${skillDirs.length}` });
    }
  }

  // 4. 双语结构
  for (const [a, b, labelA, labelB] of [['README.md', 'README.en.md', '中文 README', '英文 README'], ['DEMO.md', 'DEMO.en.md', '中文 DEMO', '英文 DEMO']] as const) {
    const diff = shapeDifference(docShape(docs[a]), docShape(docs[b]), labelA, labelB);
    if (diff) problems.push({ check: '双语结构', detail: diff });
  }

  // 5. 公开内容
  const findings = checkPublicContent(listRepoFiles(root), root);
  for (const f of findings) problems.push({ check: '公开内容体检', detail: `${f.file}:${f.line} ${f.category}` });

  // 6. 测试数：面向读者的文档 ↔ 验证记录顶部的定义（验证记录自己各版本的历史数字不对）
  if (existsSync(join(root, 'docs/VERIFICATION.md'))) {
    const readerDocs: Record<string, string> = { ...docs };
    if (existsSync(join(root, 'CONTRIBUTING.md'))) readerDocs['CONTRIBUTING.md'] = read('CONTRIBUTING.md');
    problems.push(...testCountProblems(readerDocs, read('docs/VERIFICATION.md')));
  }

  // 7. 模块依赖方向（规则表在 scripts/dep-rules.mts，与 AGENTS.md 的表同源）
  for (const d of checkRepo(root)) problems.push({ check: '依赖方向', detail: `${d.file}:${d.line} ${d.message}` });

  // 8. 平台默认预算：代码里的唯一定义 ↔ README、模板、界面提示里的说法
  const budgetSources: Record<string, string> = {};
  for (const rel of BUDGET_SOURCES) if (existsSync(join(root, rel))) budgetSources[rel] = read(rel);
  problems.push(...budgetProblems(budgetSources, read('packages/server/src/services/config.ts')));

  // 9. 错题集：索引 ↔ 正文 ↔ 锚点；新条目的「对应测试」「覆盖缺口」
  if (existsSync(join(root, 'docs/REGRESSIONS.md'))) problems.push(...regressionProblems(read('docs/REGRESSIONS.md'), root));

  return problems;
}

// ─── 命令行入口 ───────────────────────────────────────────────────────────

function main(): void {
  const digestIndex = process.argv.indexOf('--digest');
  if (digestIndex >= 0) {
    const word = process.argv[digestIndex + 1];
    if (!word) { console.error('用法：npx tsx scripts/reconcile.mts --digest "词"'); process.exit(2); }
    console.log(digestOfWord(word));
    return;
  }
  const problems = runReconcile();
  if (problems.length === 0) {
    console.log('对账与体检：全部对得上');
    return;
  }
  console.error(`对账与体检：发现 ${problems.length} 处问题`);
  for (const p of problems) console.error(`  [${p.check}] ${p.detail}`);
  process.exit(1);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
