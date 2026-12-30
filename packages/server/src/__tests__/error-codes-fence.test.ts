import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ERROR_CODES, errorCodeMeta, RETRYABLE_ERROR_CODES } from '../types/error-codes.js';

/**
 * A10 · 错误 / 拒绝码的围栏（2026-12-30）
 *
 * 码的唯一出处是 types/error-codes.ts。这里盯两头：
 *  ① 源码里新写了一个码的字面量、却没登记 → 红（把漏的那几个原样打出来，照着登记即可）；
 *  ② 登记了、源码里却已经没人用 → 红（删路径时顺手删登记，别让枚举变成化石）。
 * 扫描不截断：全部非测试源码文件都走到。
 */

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '__tests__' || entry.name === 'dist') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.isFile() && /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) && !entry.name.endsWith('.d.ts')) out.push(full);
  }
  return out;
}

/** 四种"结构化"写字面量的地方：toolError('X' / code: 'X' / code = 'X' / export const SOMETHING_CODE = 'X' */
const LITERAL = /\btoolError\(\s*'([A-Z][A-Z0-9_]+)'|\bcode:\s*'([A-Z][A-Z0-9_]+)'|\bcode\s*=\s*'([A-Z][A-Z0-9_]+)'|\bexport const [A-Z0-9_]+_CODE = '([A-Z][A-Z0-9_]+)'/g;
/** 任何带引号的大写标识符：给"没人用"的检查用（有的码是以裸字符串参数或类型联合的写法出现的） */
const ANY_QUOTED = /'([A-Z][A-Z0-9_]+)'/g;

function scanSources(): { structured: Map<string, number>; quoted: Set<string> } {
  const structured = new Map<string, number>();
  const quoted = new Set<string>();
  let files = 0;
  for (const file of walk(SRC)) {
    if (file.includes(`${join('types', 'error-codes.ts')}`)) continue; // 枚举自身不算"使用"
    files++;
    const text = readFileSync(file, 'utf8');
    LITERAL.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = LITERAL.exec(text)) !== null) {
      const code = m[1] ?? m[2] ?? m[3] ?? m[4];
      structured.set(code, (structured.get(code) ?? 0) + 1);
    }
    ANY_QUOTED.lastIndex = 0;
    while ((m = ANY_QUOTED.exec(text)) !== null) quoted.add(m[1]);
  }
  expect(files).toBeGreaterThan(50); // 前提：确实扫到了源码（不然下面几条是空转）
  return { structured, quoted };
}

describe('A10 · 错误码枚举与源码对得上', () => {
  const { structured: used, quoted } = scanSources();
  const registered = Object.keys(ERROR_CODES);

  it('源码里每一个结构化写出的错误码字面量都在枚举里（新加一种码先登记）', () => {
    const missing = [...used.keys()].filter(c => !registered.includes(c)).sort();
    expect(missing.map(c => `  ${c}: M('…', …, '…'),`).join('\n')).toBe('');
    expect(used.size).toBeGreaterThan(50);
  });

  it('枚举里没有已经没人用的码（源码里任何地方都找不到这个字面量）', () => {
    const dead = registered.filter(c => !used.has(c) && !quoted.has(c)).sort();
    expect(dead).toEqual([]);
  });

  it('枚举自身说得通：每个码都有说明与归类，可重试集合与元数据一致，说明不写内部路径', () => {
    for (const code of registered) {
      const meta = errorCodeMeta(code)!;
      expect(meta.about.length, code).toBeGreaterThan(3);
      expect(meta.about, code).not.toMatch(/src\/|\.ts\b/);
      expect(['input', 'permission', 'resource', 'network', 'limit', 'cancelled', 'conflict', 'internal'], code).toContain(meta.area);
    }
    expect([...RETRYABLE_ERROR_CODES].sort()).toEqual(registered.filter(c => ERROR_CODES[c as keyof typeof ERROR_CODES].retryable).sort());
    expect(errorCodeMeta('NOT_A_CODE')).toBeUndefined();
    expect(errorCodeMeta(42)).toBeUndefined();
  });
});
