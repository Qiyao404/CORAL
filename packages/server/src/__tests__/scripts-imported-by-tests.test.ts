import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect } from 'vitest';

/**
 * 被 import 进测试的脚本不许带 shebang（2026-12-26，REG-84）。
 *
 * 真实出过的事：`scripts/write-build-info.mjs` 第一行是 `#!/usr/bin/env node`，被这个包里的测试 import。
 * 本机工作区是 LF，全绿；CI 的 Windows 机器检出时文件转成 CRLF，转译器剥 shebang 的逻辑遇着 `\r\n` 剥不掉，
 * 残留的 `#!` 成了语法错误——那一格作业整份红，而 Ubuntu（LF）照常绿。
 * 这种"本机绿、CI 红"的坑没法靠跑测试发现，只能靠规矩 + 这条守卫：凡是被测试 import 的脚本，文件头不许是 `#!`。
 * （本机复现的办法：把提交重新克隆一份——检出即 CRLF——再跑，见 docs/REGRESSIONS.md。）
 */

const REPO_ROOT = join(import.meta.dirname, '..', '..', '..', '..');
const SCRIPT_DIR = join(REPO_ROOT, 'scripts');
/** 测试文件所在的位置（相对仓库根）：三端的源码树 + 技能共用零件的测试 */
const TEST_ROOTS = ['packages/server/src', 'packages/web/src', 'packages/progress/src', 'skills/_lib'];

function walk(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist') continue;
    const abs = join(dir, name);
    if (statSync(abs).isDirectory()) walk(abs, out);
    else if (/\.(test|spec)\.(ts|tsx|mts|mjs)$/.test(name)) out.push(abs);
  }
  return out;
}

/** 测试源码里以字符串形式出现的 scripts/xxx 路径（import … from '…/scripts/xxx' 与 import('…/scripts/xxx') 都算） */
export function importedScriptNames(testSource: string): string[] {
  return [...new Set([...testSource.matchAll(/scripts\/([A-Za-z0-9_.-]+\.(?:mjs|mts|cjs|ts|js))(?=['"`])/g)].map(m => m[1]))];
}

describe('被测试 import 的 scripts/ 脚本不带 shebang', () => {
  const testFiles = TEST_ROOTS.flatMap(root => walk(join(REPO_ROOT, root)));
  const names = new Set<string>();
  for (const file of testFiles) {
    for (const name of importedScriptNames(readFileSync(file, 'utf-8'))) names.add(name);
  }
  // 只看仓库根的 scripts/ 里确实存在的文件（技能自己的 scripts/ 目录里的同名脚本不在此列）
  const imported = [...names].filter(name => existsSync(join(SCRIPT_DIR, name))).sort();

  it('前提：确实找到了被测试 import 的脚本（不少于 5 个，其中有构建身份脚本）', () => {
    expect(testFiles.length).toBeGreaterThan(50);
    expect(imported.length).toBeGreaterThanOrEqual(5);
    expect(imported).toContain('write-build-info.mjs');
  });

  it(`这 ${imported.length} 个脚本的文件头都不是 #!`, () => {
    const withShebang = imported.filter(name => readFileSync(join(SCRIPT_DIR, name), 'utf-8').startsWith('#!'));
    expect(withShebang, '这些脚本被测试 import，不该带 shebang（CRLF 检出时会让整份测试文件加载失败）').toEqual([]);
  });

  it('识别规则本身：认 scripts/ 下带扩展名、后面紧跟引号的路径；别的不认', () => {
    const source = [
      "from '../../../../scripts/dep-rules.mts'",
      "await import('../../scripts/prove.mts')",
      "readFileSync('scripts/x.mts', 'utf8')",
      "not a path: scripts/ no extension'",
      "scripts/only-dir/'",
    ].join('\n');
    expect(importedScriptNames(source)).toEqual(['dep-rules.mts', 'prove.mts', 'x.mts']);
  });
});
