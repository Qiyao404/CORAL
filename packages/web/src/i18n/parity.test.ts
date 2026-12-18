/// <reference types="vite/client" />
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, dirname, resolve, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { zh } from './zh';
import { en } from './en';

/**
 * 界面双语的对齐检查（2026-12-17）。
 * "README / DEMO 中英同步"靠的是记性，界面文案同理：多一个少一个键、占位符对不上、
 * 代码里写了个字典里没有的键（界面上就会直接显示键名）——都应当有东西守着，而不是等用户看见。
 */

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), '..');   // packages/web/src
const PLACEHOLDER = /\{([A-Za-z0-9_]+)\}/g;

const namespaceModules = import.meta.glob<Record<string, Record<string, string>>>('./zh.*.ts', { eager: true, import: 'zh' });
const namespaceModulesEn = import.meta.glob<Record<string, Record<string, string>>>('./en.*.ts', { eager: true, import: 'en' });

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name === '__tests__' || name === 'i18n') continue;
    const abs = join(dir, name);
    if (statSync(abs).isDirectory()) out.push(...sourceFiles(abs));
    else if (/\.(ts|tsx)$/.test(name) && !/\.test\./.test(name)) out.push(abs);
  }
  return out;
}

describe('界面双语：中英字典对齐', () => {
  it('键集合完全相同（多一个、少一个都算没同步）', () => {
    const zhKeys = Object.keys(zh).sort();
    const enKeys = Object.keys(en).sort();
    expect(zhKeys.length).toBeGreaterThan(500);   // 前提：确实在读完整的字典
    expect(enKeys).toEqual(zhKeys);
  });

  it('没有空文案；值不是键名自己（占位没填）', () => {
    for (const [key, text] of Object.entries(zh)) {
      expect(typeof text === 'string' && text.trim().length > 0, `zh ${key}`).toBe(true);
      expect(text, `zh ${key}`).not.toBe(key);
    }
    for (const [key, text] of Object.entries(en)) {
      expect(typeof text === 'string' && text.trim().length > 0, `en ${key}`).toBe(true);
      expect(text, `en ${key}`).not.toBe(key);
    }
  });

  it('同一个键两边的占位符一致', () => {
    const bad: string[] = [];
    for (const key of Object.keys(zh)) {
      const a = [...(zh[key]?.matchAll(PLACEHOLDER) ?? [])].map(m => m[1]).sort();
      const b = [...(en[key]?.matchAll(PLACEHOLDER) ?? [])].map(m => m[1]).sort();
      if (a.join(',') !== b.join(',')) bad.push(`${key}: zh {${a.join(',')}} / en {${b.join(',')}}`);
    }
    expect(bad).toEqual([]);
  });

  it('同一个键不会在两个命名空间文件里各定义一次（合并时后者悄悄盖掉前者）', () => {
    for (const [lang, mods] of [['zh', namespaceModules], ['en', namespaceModulesEn]] as const) {
      const owner = new Map<string, string>();
      const dup: string[] = [];
      for (const [file, dict] of Object.entries(mods)) {
        for (const key of Object.keys(dict ?? {})) {
          const prev = owner.get(key);
          if (prev) dup.push(`${key}: ${prev} 与 ${file}`);
          owner.set(key, file);
        }
      }
      expect(dup, lang).toEqual([]);
      // 前提：命名空间文件都读到了，并且加起来就是合并后的字典
      expect(owner.size, lang).toBe(Object.keys(lang === 'zh' ? zh : en).length);
    }
  });
});

describe('界面双语：代码里用到的键都存在', () => {
  it('t("a.b") 这种字面量键都在权威字典（zh）里——不在的话界面上会直接显示键名', () => {
    const missing: string[] = [];
    let used = 0;
    for (const abs of sourceFiles(SRC)) {
      const text = readFileSync(abs, 'utf-8');
      for (const m of text.matchAll(/\bt\(\s*['"]([a-z][a-zA-Z0-9]*(?:\.[a-zA-Z0-9_]+)+)['"]/g)) {
        used++;
        if (!(m[1] in zh)) missing.push(`${relative(SRC, abs)}: ${m[1]}`);
      }
    }
    expect(used).toBeGreaterThan(200);   // 前提：确实扫到了调用处
    expect(missing).toEqual([]);
  });
});
