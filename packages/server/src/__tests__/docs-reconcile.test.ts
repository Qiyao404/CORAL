import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  parseBuiltinToolTable, parseSkillList, countClaims, docShape, shapeDifference,
  checkPublicContent, digestOfWord, versionClaims, listSkillDirs, runReconcile,
  declaredTestCounts, testCountClaims, testCountProblems, platformDefaultBudget, budgetClaims, budgetProblems,
  parseRegressions, regressionProblems, REGRESSION_FIELDS_FROM,
  BLOCKED_WORD_DIGESTS, REPO_ROOT, type DocShape,
} from '../../../../scripts/reconcile.mts';

/**
 * 对账与体检（2026-12-17）：scripts/reconcile.mts 的单元测试 + 对当前仓库的真实检查。
 * 最后一组就是 CI 里跑的那一关——README 与源码对不上、中英文档走形、公开内容里混进不该有的东西，都会在这里红。
 */

const README_TOOLS_ZH = `## 内置工具清单（3 个）

| 工具 | 说明 | 权限 |
|------|------|------|
| \`todo_write\` | 清单 | auto |
| \`fs_list\` / \`fs_read\` | 读 | auto |
| \`http_fetch\` | 抓取 | auto |

## 下一个二级标题
| \`不该被收进来\` | x | x |
`;

const README_TOOLS_EN = `## Built-in Tools (3)

| Tool | Description | Permission |
|------|------|------|
| \`todo_write\` | list | auto |
| \`fs_list\` / \`fs_read\` | read | auto |
| \`http_fetch\` | fetch | auto |

## Next section
`;

const README_SKILLS = `## 技能生态

### 内置 Skill 清单（3 个）

#### 分类一
| Skill | 模式 | 说明 |
|-------|:--:|------|
| \`alpha\` | llm_only | 甲 |
| \`beta\` | script | 乙 |

#### 分类二
| Skill | 模式 | 说明 |
|-------|:--:|------|
| \`gamma\` | llm_only | 丙 |

### 创建自定义 Skill
| \`delta\` | x | x |
`;

describe('解析：README 里的清单', () => {
  it('内置工具清单（中 / 英）：一格里有几个就收几个；到下一个同级标题为止', () => {
    for (const md of [README_TOOLS_ZH, README_TOOLS_EN]) {
      expect(parseBuiltinToolTable(md)).toEqual({ names: ['todo_write', 'fs_list', 'fs_read', 'http_fetch'], claimedCount: 3 });
    }
  });

  it('内置技能清单：跨多个分类小表；到下一个三级标题为止', () => {
    expect(parseSkillList(README_SKILLS)).toEqual({ names: ['alpha', 'beta', 'gamma'], claimedCount: 3 });
  });

  it('没有对应的标题 → 空清单、个数未知（不抛异常）', () => {
    expect(parseBuiltinToolTable('# 什么都没有\n')).toEqual({ names: [], claimedCount: null });
    expect(parseSkillList('')).toEqual({ names: [], claimedCount: null });
  });

  it('正文里的个数说法：中英两种写法都认，去重', () => {
    const text = '共 25 个内置工具，25 built-in tools，另有 42 个技能 / 42-skill / 42 skills，图里写 Skills (42)';
    expect(countClaims(text)).toEqual({ builtinTools: [25], skills: [42] });
    expect(countClaims('版本 2.8.3 与 12345 无关')).toEqual({ builtinTools: [], skills: [] });
  });
});

describe('解析：测试数（定义在验证记录顶部，其余文档照着它查）', () => {
  const VERIFICATION = [
    '# 验证记录', '', '## 2.8.6', '', '| 项 | 结果 | 怎么复现 |', '|---|---|---|',
    '| 单元 / 集成测试（服务端） | 1448 条全绿 | `npx vitest run` |',
    '| 进度协议包 | 4 条全绿 | `npm run test -w packages/progress` |',
    '| 前端 | 137 条全绿 | `npx vitest run` |',
    '', '**没跑什么**', '', '## 2.8.5', '',
    '| 单元 / 集成测试（服务端） | 1339 条全绿 | x |', '| 前端 | 124 条全绿 | x |',
  ].join('\n');

  it('定义只认最上面一节"跑了什么"表里的三行；下面各版本的历史数字不算', () => {
    expect(declaredTestCounts(VERIFICATION)).toEqual({ server: 1448, progress: 4, web: 137 });
    // 找不到就是 null——由调用方报"定义缺失"，不能悄悄退回历史数字
    expect(declaredTestCounts('# 验证记录\n\n## 2.8.6\n\n没有表\n')).toEqual({ server: null, progress: null, web: null });
  });

  it('文档里的说法：中英各两种写法、去重；端口、Node 版本这类数字不算', () => {
    // 每种写法单独一段例文：两种写在同一段里会互相掩护——删掉一种的识别，另一种顶上，用例照样绿
    expect(testCountClaims('| 质量 | Vitest（1205 用例 + 前端 95）+ GitHub Actions（ubuntu × Node 20/22）|')).toEqual({ server: [1205], web: [95] });
    expect(testCountClaims('- **测试**：1205 个用例（Vitest，服务端）+ 95 个（前端），覆盖内核循环等模块。')).toEqual({ server: [1205], web: [95] });
    expect(testCountClaims('| Quality | Vitest (1205 cases + 95 web) + GitHub Actions (ubuntu × Node 20/22) |')).toEqual({ server: [1205], web: [95] });
    expect(testCountClaims('- **Tests**: 1205 cases (Vitest, server) + 95 (web) covering the kernel loop.')).toEqual({ server: [1205], web: [95] });
    // 同一个数在一份文档里出现多次只算一个
    expect(testCountClaims('Vitest（1205 用例 + 前端 95）\n1205 个用例（Vitest，服务端）+ 95 个（前端）')).toEqual({ server: [1205], web: [95] });
    // 端口与 Node 版本：不带"用例 / cases / Vitest"的行不看；带了的行里也不会被当成测试数
    expect(testCountClaims('npm run dev            # 后端 3001 + 前端 5173')).toEqual({ server: [], web: [] });
    // 一份完全没提测试数的文档 → 空
    expect(testCountClaims('# 标题\n\nnpm run dev  # 后端 3001 + 前端 5173\n')).toEqual({ server: [], web: [] });
  });

  it('与定义不一致 → 每处报一条，写明哪里写了多少、定义是多少；一致 → 空', () => {
    const stale = { 'README.md': 'Vitest（1205 用例 + 前端 95）', 'README.en.md': 'Vitest (1448 cases + 95 web)', 'DEMO.md': '# 没提测试数' };
    expect(testCountProblems(stale, VERIFICATION)).toEqual([
      { check: '测试数（服务端）', detail: 'README.md 里写 1205，验证记录是 1448' },
      { check: '测试数（前端）', detail: 'README.md 里写 95，验证记录是 137' },
      { check: '测试数（前端）', detail: 'README.en.md 里写 95，验证记录是 137' },
    ]);
    expect(testCountProblems({ 'README.md': 'Vitest（1448 用例 + 前端 137）' }, VERIFICATION)).toEqual([]);
  });

  it('定义本身缺行 → 报"定义缺失"并点名缺哪几行（而不是拿 null 去比、把所有文档都判成不一致）', () => {
    const got = testCountProblems({ 'README.md': 'Vitest（1448 用例 + 前端 137）' }, '# 验证记录\n\n## 2.8.6\n\n| 前端 | 137 条全绿 |\n');
    expect(got).toEqual([{ check: '测试数（定义）', detail: 'docs/VERIFICATION.md 顶部一节的"跑了什么"表里没找到：server、progress（要写成"| 前端 | 137 条全绿 |"这样）' }]);
  });
});

describe('错题集：索引 ↔ 正文 ↔ 锚点，新条目的两个字段', () => {
  const LEDGER = [
    '# 错题集', '', '## 索引', '', '| 编号 | 一句话 | 层 | 根因类别 |', '|---|---|---|---|',
    '| [REG-72](#reg-72) | 旧条目 | x | y |',
    '| [REG-73](#reg-73) | 新条目 | x | y |',
    '| [REG-74](#reg-74) | 缺字段 | x | y |',
    '| [REG-99](#reg-99) | 索引里有、正文里没有 | x | y |',
    '', '<a name="reg-72"></a>', '## REG-72 · 旧条目不带字段也行', '**现象**：x', '',
    '<a name="reg-73"></a>', '## REG-73 · 新条目',
    '**现象**：x',
    '**对应测试**：`packages/server/src/__tests__/docs-reconcile.test.ts`（解析）、`packages/server/src/__tests__/nope.test.ts`、`packages/server/src/services/config.ts`、`packages/web/src/hooks/__tests__/run-ux.test.ts`',
    '**覆盖缺口**：无', '',
    '## REG-74 · 缺锚点、缺两个字段', '**现象**：x', '**防回归检查**：', '- [x] 有一行防回归检查，但那不是这两个字段', '',
    '## 模块 → 高频雷区地图', '', '| 改这里时 | 必查 |', '|---|---|', '| 雷区地图里提到 REG-74 | 不算正文 |',
  ].join('\n');

  it('解析：正文各节、索引行、锚点各是哪些编号；「对应测试」行里的路径（后面的说明不算）', () => {
    const parsed = parseRegressions(LEDGER);
    expect(parsed.sections.map(s => s.number)).toEqual([72, 73, 74]);
    expect(parsed.indexed).toEqual([72, 73, 74, 99]);
    expect(parsed.anchors).toEqual([72, 73]);
    expect(parsed.sections.map(s => [s.number, s.anchored, s.hasGaps])).toEqual([[72, true, false], [73, true, true], [74, false, false]]);
    expect(parsed.sections[1].testPaths).toEqual([
      'packages/server/src/__tests__/docs-reconcile.test.ts', 'packages/server/src/__tests__/nope.test.ts',
      'packages/server/src/services/config.ts', 'packages/web/src/hooks/__tests__/run-ux.test.ts',
    ]);
    // 雷区地图里的 REG-74 不是一节正文
    expect(parsed.sections).toHaveLength(3);
  });

  it('旧条目不追；新条目缺字段、引用了不存在 / 不是测试的文件、缺锚点、索引孤儿 → 逐条点名', () => {
    const from = REGRESSION_FIELDS_FROM;
    expect(from).toBe(73);
    expect(regressionProblems(LEDGER, REPO_ROOT, from)).toEqual([
      { check: '错题集（对应测试）', detail: 'REG-73 引用的 packages/server/src/__tests__/nope.test.ts 不存在' },
      { check: '错题集（对应测试）', detail: 'REG-73 引用的 packages/server/src/services/config.ts 不是测试文件' },
      { check: '错题集（缺锚点）', detail: 'REG-74 正文前没有 <a name="reg-74"></a>，索引里指向它的链接是坏的' },
      { check: '错题集（对应测试）', detail: 'REG-74 缺「**对应测试**：」行，或行里没有引用测试文件' },
      { check: '错题集（覆盖缺口）', detail: 'REG-74 缺「**覆盖缺口**：」行（没有缺口就写「无」）' },
      { check: '错题集（索引孤儿）', detail: 'REG-99 在索引表里，正文里没有这一节' },
    ]);
  });

  it('正文重复、索引重复、有正文没索引、锚点孤儿 → 也报；从更早的编号起算时旧条目也要字段', () => {
    const messy = [
      '## 索引', '| [REG-1](#reg-1) | a |', '| [REG-1](#reg-1) | a |', '| [REG-3](#reg-3) | a |',
      '<a name="reg-1"></a>', '## REG-1 · 甲', '<a name="reg-1"></a>', '## REG-1 · 甲（第二次）', '<a name="reg-5"></a>',
      '## REG-2 · 没有索引行',
    ].join('\n');
    expect(regressionProblems(messy, REPO_ROOT, 999)).toEqual([
      { check: '错题集（正文重复）', detail: 'REG-1 在正文里出现了两次' },
      { check: '错题集（索引重复）', detail: 'REG-1 在索引表里出现了两次' },
      { check: '错题集（缺索引）', detail: 'REG-2 有正文，索引表里没有这一行' },
      { check: '错题集（缺锚点）', detail: 'REG-2 正文前没有 <a name="reg-2"></a>，索引里指向它的链接是坏的' },
      { check: '错题集（索引孤儿）', detail: 'REG-3 在索引表里，正文里没有这一节' },
      { check: '错题集（锚点孤儿）', detail: '锚点 reg-5 后面没有对应的正文' },
    ]);
    // 从 2 起算：REG-2 也要两个字段
    expect(regressionProblems(messy, REPO_ROOT, 2).map(p => p.check)).toEqual([
      '错题集（正文重复）', '错题集（索引重复）', '错题集（缺索引）', '错题集（缺锚点）', '错题集（对应测试）', '错题集（覆盖缺口）', '错题集（索引孤儿）', '错题集（锚点孤儿）',
    ]);
  });
});

describe('解析：平台默认预算（定义在代码里，其余位置照着它查）', () => {
  const CONFIG_TS = "export const PLATFORM_DEFAULT_BUDGET = { steps: 200, tokens: 10_000_000 } as const;\n";

  it('从 config.ts 里读出唯一定义（下划线分隔的数也认）；找不到 → null', () => {
    expect(platformDefaultBudget(CONFIG_TS)).toEqual({ steps: 200, tokens: 10_000_000 });
    expect(platformDefaultBudget('export const X = 1;\n')).toBeNull();
  });

  it("各种写法都认：中文两种、英文两种、模板里的注释行；无关的数字不算", () => {
    expect(budgetClaims('都没设时默认 200 步 / 1000 万 token。')).toEqual({ steps: [200], tokens: [10_000_000] });
    expect(budgetClaims('填 0 = 无上限（默认 1000 万 token）\n填 0 = 无上限（默认 200 步）')).toEqual({ steps: [200], tokens: [10_000_000] });
    expect(budgetClaims('Code default: 200 steps / 10M tokens; 0 means no cap')).toEqual({ steps: [200], tokens: [10_000_000] });
    expect(budgetClaims('Enter 0 = unlimited (default 10M tokens)\nEnter 0 = unlimited (default 200 steps)')).toEqual({ steps: [200], tokens: [10_000_000] });
    expect(budgetClaims('# RUN_MAX_STEPS=200\n# RUN_MAX_TOKENS=10000000\n')).toEqual({ steps: [200], tokens: [10_000_000] });
    // 这些不是"默认预算"的说法：进度百分比、绝对步数档、单次输出上限、历史数字
    expect(budgetClaims('步数到 70% 档注入收敛提示，无上限预算用 20/40 绝对步数档\nLLM_MAX_OUTPUT_TOKENS=8192\n默认最多重试 2 次')).toEqual({ steps: [], tokens: [] });
  });

  it('与定义不一致 → 每处报一条；一致 → 空；定义找不到 → 报"定义缺失"', () => {
    const stale = {
      'README.md': '默认 100 万 token，上限 1000 万',
      'README.en.md': 'defaults to 200 steps / 10M tokens',
      '.env.example': 'RUN_MAX_STEPS=40\nRUN_MAX_TOKENS=500000',
      'USE.md': '# 没提',
    };
    expect(budgetProblems(stale, CONFIG_TS)).toEqual([
      { check: '默认预算（token）', detail: 'README.md 里写 1M token，代码定义是 10M token' },
      { check: '默认预算（步数）', detail: '.env.example 里写 40 步，代码定义是 200 步' },
      { check: '默认预算（token）', detail: '.env.example 里写 500000 token，代码定义是 10M token' },
    ]);
    expect(budgetProblems({ 'README.md': '默认 200 步 / 1000 万 token' }, CONFIG_TS)).toEqual([]);
    expect(budgetProblems({ 'README.md': '默认 200 步' }, 'export const X = 1;')).toEqual([
      { check: '默认预算（定义）', detail: 'packages/server/src/services/config.ts 里没找到 PLATFORM_DEFAULT_BUDGET = { steps: …, tokens: … }' },
    ]);
  });
});

describe('数磁盘上随仓库发布的内置技能', () => {
  // 这一项对的是 README 的"内置技能清单"，也就是"随仓库发布"的技能。服务直接跑在仓库里时，运行时新建的技能
  // 也会落在 skills/ 下——那些没加进仓库，README 不列，对账也不该算（否则本地永远是红的）。
  // 判断依据是 git 索引，不是清单里的 source：随仓库发布的技能里也有写着 source: user 的。
  let root: string;
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'coral-reconcile-skills-'));
    const skill = (name: string, source: string) => {
      mkdirSync(join(root, 'skills', name), { recursive: true });
      writeFileSync(join(root, 'skills', name, 'SKILL.md'), `---\nname: ${name}\n${source}---\n\n# ${name}\n`, 'utf-8');
    };
    skill('alpha', '');                                   // 随仓库发布
    skill('delta', 'source: user\n');                     // 随仓库发布、但清单写着 source: user（仓库里真实存在）
    skill('beta', 'source: user\n');                      // 运行时新建、没加进仓库
    mkdirSync(join(root, 'skills', 'no-manifest'), { recursive: true });
    mkdirSync(join(root, 'skills', '.history', 'alpha'), { recursive: true });
    writeFileSync(join(root, 'skills', '.history', 'alpha', 'SKILL.md'), '---\nname: alpha\n---\n\n旧版\n', 'utf-8');
    const git = (args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    git(['init', '-q']);
    git(['add', 'skills/alpha/SKILL.md', 'skills/delta/SKILL.md']);
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it('只数 git 索引里的：运行时新建的、没有清单的目录、隐藏目录都不算；清单写着 source: user 但已发布的照算', () => {
    expect(listSkillDirs(root)).toEqual(['alpha', 'delta']);
  });

  it('加进索引之后才开始算（要发布一个新技能，就得同时把它写进 README）', () => {
    execFileSync('git', ['add', 'skills/beta/SKILL.md'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    expect(listSkillDirs(root)).toEqual(['alpha', 'beta', 'delta']);
  });

  it('不在 git 仓库里 → 退回"全部带清单的目录"', () => {
    const plain = mkdtempSync(join(tmpdir(), 'coral-reconcile-plain-'));
    try {
      mkdirSync(join(plain, 'skills', 'one'), { recursive: true });
      writeFileSync(join(plain, 'skills', 'one', 'SKILL.md'), '---\nname: one\nsource: user\n---\n', 'utf-8');
      mkdirSync(join(plain, 'skills', 'two'), { recursive: true });
      expect(listSkillDirs(plain)).toEqual(['one']);
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });
});

describe('解析：文档骨架（双语结构）', () => {
  const doc = (body: string) => body;

  it('标题层级序列 / 表格数 / 代码块数；代码块里的 # 和 | 不算', () => {
    const md = doc([
      '# 标题', '文字', '## 二级', '| a | b |', '|---|---|', '```', '# 不是标题', '|---|', '```', '### 三级', '---',
    ].join('\n'));
    expect(docShape(md)).toEqual({ headings: [1, 2, 3], tables: 1, codeBlocks: 1 });
  });

  it('骨架一致 → null；少一节 / 少一张表 / 层级变了 → 说清差在哪', () => {
    const a: DocShape = { headings: [2, 3, 3], tables: 2, codeBlocks: 1 };
    expect(shapeDifference(a, { headings: [2, 3, 3], tables: 2, codeBlocks: 1 })).toBeNull();
    expect(shapeDifference(a, { headings: [2, 3], tables: 2, codeBlocks: 1 })).toContain('标题数 3 ↔ 2');
    expect(shapeDifference(a, { headings: [2, 2, 3], tables: 2, codeBlocks: 1 })).toContain('第 2 个标题的层级 3 ↔ 2');
    expect(shapeDifference(a, { headings: [2, 3, 3], tables: 1, codeBlocks: 1 })).toContain('表格数 2 ↔ 1');
    expect(shapeDifference(a, { headings: [2, 3, 3], tables: 2, codeBlocks: 0 })).toContain('代码块数 1 ↔ 0');
  });
});

describe('公开内容体检', () => {
  let dir: string;
  const FAKE_KEY = `sk-${'a1b2c3d4'.repeat(4)}`;                 // 32 位 → 够长，像真密钥
  const TEST_WORD = 'zzqx-vqw';                                 // 测试专用的"屏蔽词"，摘要由测试传入
  const TEST_WORD_ZH = '丙丁戊';                                 // 同上，中文
  const DIGESTS = [digestOfWord(TEST_WORD), digestOfWord(TEST_WORD_ZH)];
  const write = (rel: string, text: string) => {
    mkdirSync(join(dir, rel, '..'), { recursive: true });
    writeFileSync(join(dir, rel), text, 'utf-8');
  };
  const run = (files: string[]) => checkPublicContent(files, dir, DIGESTS);
  const cats = (files: string[]) => run(files).map(f => `${f.file}:${f.line} ${f.category}`);

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'coral-reconcile-'));
    write('clean.md', '# 干净的文档\n普通内容，什么都没有。\n');
    write('env.md', `LLM_API_KEY=${FAKE_KEY}\n`);
    write('private-key.txt', '-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----\n');
    write('path.md', '装在 C:\\Users\\someone\\coral 下面\n');
    write('placeholder-path.md', '装在 C:\\Users\\<用户名>\\coral 下面；或 C:/Users/your-name/app\n');
    write('word.md', `这里出现了 ${TEST_WORD} 这个词\n`);
    write('word-zh.md', `这一行里有${TEST_WORD_ZH}这三个字连在一起\n`);
    write('word-ok.md', '丙丁和戊中间隔着别的字；zzqxvq 也只是前缀\n');
    // 每种写法单独一行——一行只报一次，写在同一行里测不出"某一种写法漏了"
    write('word-split.md', 'zzqx_vqw\nZZQX VQW\nzzqx-vqw\n');
    // 两个普通单词挨在一起（open … code）不该被拼成别人的产品名
    write('no-concat.md', "print(open('x'))\n{ name: '读文件', code: () => `print(open(f))` }\n");
    write('__tests__/fixture.test.ts', `const key = '${FAKE_KEY}';\n`);
    write('__tests__/words.test.ts', `const s = '${TEST_WORD}';\n`);
    write('package-lock.json', `{"name":"${TEST_WORD}"}\n`);
    write('bin.dat', `ok\u0000${FAKE_KEY}`);
    write('data/run.json', '{}');
    write('.env', 'A=1');
    write('.env.local', 'A=1');
    write('.env.example', 'A=1');
    write('.github/workflows/ci.yml', 'name: CI');
    write('skills/x/.history/old.md', '旧版本');
    write('docs/report.docx', 'binary');
  });
  afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

  it('密钥形态、私钥、带具体用户名的本机路径、屏蔽词各报一条；占位符路径不报', () => {
    expect(cats(['clean.md'])).toEqual([]);
    expect(cats(['env.md'])).toEqual(['env.md:1 模型服务密钥']);
    expect(cats(['private-key.txt'])).toEqual(['private-key.txt:1 私钥']);
    expect(cats(['path.md'])).toEqual(['path.md:1 带具体用户名的本机路径']);
    expect(cats(['placeholder-path.md'])).toEqual([]);
    expect(cats(['word.md'])).toEqual(['word.md:1 不该出现的词']);
    // 中文按连续汉字段里的 2–4 字片段匹配
    expect(cats(['word-zh.md'])).toEqual(['word-zh.md:1 不该出现的词']);
  });

  it('结果里只有"文件 + 行号 + 类别"，绝不回显命中的内容', () => {
    const text = JSON.stringify(run(['env.md', 'word.md', 'word-zh.md', 'path.md']));
    expect(text).not.toContain(FAKE_KEY);
    expect(text).not.toContain(TEST_WORD);
    expect(text).not.toContain(TEST_WORD_ZH);
    expect(text).not.toContain('someone');
  });

  it('不误报：只差一个字 / 只是前缀 / 中间隔着字，都不算', () => {
    expect(cats(['word-ok.md'])).toEqual([]);
  });

  it('连字符 / 下划线 / 空格 / 大小写，都算同一个名字', () => {
    expect(cats(['word-split.md'])).toEqual([
      'word-split.md:1 不该出现的词',
      'word-split.md:2 不该出现的词',
      'word-split.md:3 不该出现的词',
    ]);
  });

  it('不把挨在一起的两个普通单词拼成别人的名字（否则 open + code 这类写法全是误报）', () => {
    expect(cats(['no-concat.md'])).toEqual([]);
  });

  it('测试文件不查密钥形态（假密钥是夹具），但照样查屏蔽词', () => {
    expect(run(['__tests__/fixture.test.ts'])).toEqual([]);
    expect(cats(['__tests__/words.test.ts'])).toEqual(['__tests__/words.test.ts:1 不该出现的词']);
  });

  it('锁文件不查词（依赖名不是我们写的）；二进制文件整个跳过', () => {
    expect(run(['package-lock.json'])).toEqual([]);
    expect(run(['bin.dat'])).toEqual([]);
  });

  it('路径规则：数据目录 / 本地 env / 工具备份目录 / 二进制文档不该进仓库；模板与 .github 不算', () => {
    expect(cats(['data/run.json'])).toEqual(['data/run.json:0 本地数据目录']);
    expect(cats(['.env'])).toEqual(['.env:0 本地环境变量文件（.env.example 这类模板除外）']);
    expect(cats(['.env.local'])).toEqual(['.env.local:0 本地环境变量文件（.env.example 这类模板除外）']);
    expect(cats(['.env.example'])).toEqual([]);
    expect(cats(['.github/workflows/ci.yml'])).toEqual([]);
    expect(cats(['skills/x/.history/old.md'])).toEqual(['skills/x/.history/old.md:0 工具的本地配置 / 备份目录']);
    expect(cats(['docs/report.docx'])).toEqual(['docs/report.docx:0 二进制文档 / 密钥文件']);
  });

  it('屏蔽词摘要是"小写 + 连字符 / 下划线视作空格 + 空白折叠"的 SHA-256', () => {
    expect(digestOfWord('Hello-World')).toBe(digestOfWord('hello world'));
    expect(digestOfWord('  a__b ')).toBe(digestOfWord('a b'));
    expect(digestOfWord('abc')).toMatch(/^[0-9a-f]{64}$/);
    expect(digestOfWord('abc')).not.toBe(digestOfWord('abd'));
  });

  it('仓库里的屏蔽词摘要表：非空、都是 64 位十六进制、没有重复', () => {
    expect(BLOCKED_WORD_DIGESTS.length).toBeGreaterThanOrEqual(50);
    expect(new Set(BLOCKED_WORD_DIGESTS).size).toBe(BLOCKED_WORD_DIGESTS.length);
    for (const d of BLOCKED_WORD_DIGESTS) expect(d).toMatch(/^[0-9a-f]{64}$/);
  });
});

// ─── 对当前仓库的真实检查（CI 里跑的就是这一组）────────────────────────────

const tmp = mkdtempSync(join(tmpdir(), 'coral-reconcile-engine-'));
process.env.DATABASE_PATH = join(tmp, 'reconcile.db');

const { RunEngine } = await import('../kernel/run-engine.js');
const { RunStore } = await import('../store/run-store.js');
const { RunEventStore } = await import('../store/run-event-store.js');
const { CheckpointStore } = await import('../store/checkpoint-store.js');
const { FilesystemSkillRegistry } = await import('../skill-runtime/filesystem-registry.js');
const { SkillExecutor } = await import('../skill-runtime/skill-executor.js');
const { closeDb } = await import('../store/index.js');
const { readFileSync } = await import('node:fs');

/** 默认配置下不注册、但文档里会列出的工具（需要环境变量显式开启） */
const OPTIONAL_BUILTINS = ['shell_run'];

afterAll(() => {
  closeDb();
  rmSync(tmp, { recursive: true, force: true });
});

describe('当前仓库：文档 ↔ 源码', () => {
  it('版本号在所有位置一致', () => {
    const claims = versionClaims();
    // 前提：该查的位置一个不漏（少一个位置等于少查一处）
    expect(claims.map(c => c.where)).toEqual([
      'package.json', 'packages/server/package.json', 'packages/web/package.json',
      'README.md 抬头', 'README.en.md 抬头', 'DEMO.md 抬头', 'DEMO.en.md 抬头',
      'packages/server/src/index.ts 启动横幅', 'CHANGELOG.md 顶节',
    ]);
    for (const c of claims) expect(c.version, c.where).toMatch(/^\d+\.\d+\.\d+$/);
    expect(new Set(claims.map(c => c.version)).size).toBe(1);
  });

  it('README 的内置工具清单（中英一致）= 运行引擎实际装配的内置工具 ∪ 可选工具', async () => {
    const skillRegistry = new FilesystemSkillRegistry(join(tmp, 'skills'));
    const engine = new RunEngine({
      llm: null as any,
      skillRegistry,
      skillExecutor: new SkillExecutor(skillRegistry),
      runStore: new RunStore(),
      eventStore: new RunEventStore(),
      checkpointStore: new CheckpointStore(),
    });
    // 绑定一个 auto 档工作区：文件类工具只有绑了工作区才装配
    const { tools } = (engine as any).buildTools(
      'run-reconcile',
      { id: 'ws-reconcile', name: 'ws', dir: tmp, permission: 'auto', createdAt: new Date().toISOString() },
      undefined, undefined, false,
    ) as { tools: Array<{ name: string; source: string }> };
    const builtins = tools.filter(t => t.source === 'builtin').map(t => t.name).sort();
    // 前提：装配出来的确实是"全部内置工具"这个量级，而不是空壳
    expect(builtins.length).toBeGreaterThanOrEqual(20);

    const read = (rel: string) => readFileSync(join(REPO_ROOT, rel), 'utf-8');
    const zh = parseBuiltinToolTable(read('README.md'));
    const en = parseBuiltinToolTable(read('README.en.md'));
    expect([...en.names].sort()).toEqual([...zh.names].sort());
    expect([...zh.names].sort()).toEqual([...new Set([...builtins, ...OPTIONAL_BUILTINS])].sort());
    expect(zh.claimedCount).toBe(zh.names.length);
    expect(en.claimedCount).toBe(en.names.length);
  }, 60_000);   // 要起一套存储与运行引擎：实测单独跑约 3 秒；全量并行时更慢，默认的 5 秒不够

  it('技能：磁盘上的目录 = README 中英清单；标题里的个数一致', () => {
    const read = (rel: string) => readFileSync(join(REPO_ROOT, rel), 'utf-8');
    const disk = listSkillDirs();
    const zh = parseSkillList(read('README.md'));
    const en = parseSkillList(read('README.en.md'));
    expect(disk.length).toBeGreaterThanOrEqual(30);   // 前提：真的在数 skills/ 目录
    expect([...zh.names].sort()).toEqual(disk);
    expect([...en.names].sort()).toEqual(disk);
    expect(zh.claimedCount).toBe(disk.length);
    expect(en.claimedCount).toBe(disk.length);
  });

  it('测试数：README 中英里的说法 = 验证记录顶部的定义', () => {
    const read = (rel: string) => readFileSync(join(REPO_ROOT, rel), 'utf-8');
    const docs = { 'README.md': read('README.md'), 'README.en.md': read('README.en.md') };
    // 前提：两份 README 里各读到了"服务端、前端"两个数——不是解析没认出来才没有问题
    for (const rel of Object.keys(docs)) {
      const claims = testCountClaims(docs[rel as keyof typeof docs]);
      expect(claims.server.length, rel).toBe(1);
      expect(claims.web.length, rel).toBe(1);
    }
    expect(testCountProblems(docs, read('docs/VERIFICATION.md'))).toEqual([]);
  });

  it('默认预算：README 中英、环境变量模板、设置页提示里的说法 = 代码里的定义', () => {
    const read = (rel: string) => readFileSync(join(REPO_ROOT, rel), 'utf-8');
    const sources = {
      'README.md': read('README.md'), 'README.en.md': read('README.en.md'), '.env.example': read('.env.example'),
      'packages/web/src/i18n/zh.settings.ts': read('packages/web/src/i18n/zh.settings.ts'),
      'packages/web/src/i18n/en.settings.ts': read('packages/web/src/i18n/en.settings.ts'),
    };
    // 前提：每个位置都确实读到了步数与 token 两个说法（不是解析没认出来才没有问题）
    for (const [rel, text] of Object.entries(sources)) {
      expect(budgetClaims(text).steps.length, rel).toBeGreaterThan(0);
      expect(budgetClaims(text).tokens.length, rel).toBeGreaterThan(0);
    }
    expect(platformDefaultBudget(read('packages/server/src/services/config.ts'))).not.toBeNull();
    expect(budgetProblems(sources, read('packages/server/src/services/config.ts'))).toEqual([]);
  });

  it('错题集：索引、正文、锚点三处对得上；REG-73 起每条带「对应测试」（真实存在的测试文件）与「覆盖缺口」', () => {
    const ledger = readFileSync(join(REPO_ROOT, 'docs/REGRESSIONS.md'), 'utf-8');
    const parsed = parseRegressions(ledger);
    // 前提：确实读到了错题集（而不是空文件）
    expect(parsed.sections.length).toBeGreaterThanOrEqual(REGRESSION_FIELDS_FROM);
    expect(parsed.sections.filter(s => s.number >= REGRESSION_FIELDS_FROM).length).toBeGreaterThanOrEqual(4);
    expect(regressionProblems(ledger, REPO_ROOT)).toEqual([]);
  });

  it('一条命令的全量对账：没有问题', () => {
    expect(runReconcile()).toEqual([]);
    // 实测单独跑约 1 秒；全量测试并行、上百个进程抢 CPU 时超过过默认的 5 秒——这是整个仓库扫一遍的固有开销
  }, 60_000);
});
