import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, existsSync } from 'fs';
import { join, relative, sep } from 'path';
import { fileURLToPath } from 'node:url';
import { OUTBOUND_EXITS } from '../outbound-exits.js';

/**
 * 出口清单（2026-12-18，堵洞的收尾）：运行时里所有"会自己发网络请求"的地方都要登记在 outbound-exits.ts，
 * 并写明靠什么把守。新出口不登记 → 这里红；登记的出口把证书校验关了 → 这里红。
 */

// 从 security/__tests__/ 往上五级是仓库根（__tests__ → security → src → server → packages → 根）
const REPO_ROOT = fileURLToPath(new URL('../../../../../', import.meta.url));
const SCAN_DIRS = ['packages/server/src', 'packages/sdk/src', 'skills'];
const SCRIPT_EXT = /\.(ts|mts|mjs|js|cjs|py|sh)$/;

/** "发请求"的写法（JS / TS 与 Python）。经共用的请求零件（skills/_lib/proxy-fetch.mjs）发请求也算——调用方照样要登记
 *  （只认 import 语句：出口清单自己的登记表里也写着这个文件名，那不是发请求） */
const NETWORK_CALL = [
  /\bfetch\s*\(/, /\bhttps?\.request\s*\(/, /\bhttps?\.get\s*\(/, /\bnet\.(connect|createConnection)\s*\(/,
  /\bnew\s+WebSocket\s*\(/, /\baxios\b/, /\bundici\b/, /\bnode-fetch\b/, /(?:from|import\s*\()\s*['"][^'"]*proxy-fetch\.mjs['"]/,
  /\brequests\.(get|post|put|patch|delete|head|request|Session)\b/, /\burlopen\s*\(/, /\bhttpx\./, /\baiohttp\./,
  /http\.client\.(HTTPS?Connection)/,
];
/** "关闭证书校验"的写法——任何出口都不许出现 */
const TLS_OFF = [
  /\bverify\s*=\s*False\b/, /\brejectUnauthorized\s*:\s*false\b/, /NODE_TLS_REJECT_UNAUTHORIZED/,
  /InsecureRequestWarning/, /--no-check-certificate/, /\bcurl\b[^\n|;]*\s--?insecure\b/, /\bcurl\b[^\n|;]*\s-k\b/,
];

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (['node_modules', '__tests__', 'dist', '.history', 'tests'].includes(entry.name)) continue;
      out.push(...sourceFiles(full));
    } else if (SCRIPT_EXT.test(entry.name) && !/\.test\./.test(entry.name) && !/\.spec\./.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}
/** 去掉注释再扫：注释里提到某种写法（比如"不设 rejectUnauthorized:false"）不算数 */
function stripComments(text: string, file: string): string {
  let out = text.replace(/\/\*[\s\S]*?\*\//g, ' ');
  out = out.replace(/^\s*\/\/.*$/gm, ' ');
  if (file.endsWith('.py')) out = out.replace(/^\s*#.*$/gm, ' ').replace(/^[ \t]*("""|''')[\s\S]*?\1/m, ' ');
  return out;
}
const rel = (f: string) => relative(REPO_ROOT, f).split(sep).join('/');
const scanned = SCAN_DIRS.map(d => join(REPO_ROOT, d)).flatMap(sourceFiles);
const codeOf = new Map(scanned.map(f => [rel(f), stripComments(readFileSync(f, 'utf8'), f)]));
// "不许关闭证书校验"管得更宽：连示例代码也算——示例会被照抄进真实项目，坏习惯一样会传染
const tlsScanned = [...SCAN_DIRS, 'examples'].map(d => join(REPO_ROOT, d)).flatMap(sourceFiles);
const tlsCodeOf = new Map(tlsScanned.map(f => [rel(f), stripComments(readFileSync(f, 'utf8'), f)]));

describe('出口清单：运行时里会自己发请求的地方都登记了', () => {
  const calling = [...codeOf.entries()].filter(([, code]) => NETWORK_CALL.some(re => re.test(code))).map(([f]) => f).sort();
  const registered = Object.keys(OUTBOUND_EXITS).sort();

  it('前提：扫描范围里有源码、也确实找得到发请求的地方（下面的检查不是空转）', () => {
    expect(scanned.length).toBeGreaterThan(50);
    expect(calling.length).toBeGreaterThan(5);
  });

  it('出现"发请求"写法的文件都在出口清单里（新出口先想清楚怎么把守，再来登记）', () => {
    const known = new Set(registered);
    const unregistered = calling.filter(f => !known.has(f));
    // 失败时按登记表的格式打出没登记的文件，照着填"是什么 / 靠什么把守"即可
    expect(unregistered.map(f => `  '${f}': { what: '…', guard: '…' },`)).toEqual([]);
  });

  it('出口清单里没有过期条目（文件还在、里面确实还有发请求的写法）', () => {
    const callingSet = new Set(calling);
    const stale = registered.filter(f => !codeOf.has(f) || !callingSet.has(f));
    expect(stale).toEqual([]);
  });

  it('每条登记都写清了"是什么"和"靠什么把守"', () => {
    const thin = registered.filter(f => {
      const e = OUTBOUND_EXITS[f];
      return !e || !e.what?.trim() || !e.guard?.trim() || e.guard.trim().length < 8;
    });
    expect(thin).toEqual([]);
  });

  it('自己发请求的 JS 技能脚本一律经共用零件发请求；有意直连的脚本列在 DIRECT_BY_DESIGN 里并写明原因', () => {
    // 走代理对它是负优化：2026-12-21 真实对照（三组查询 × 只搜索 / 带抓正文）——经代理后搜索结果明显更差
    // （出口在海外，搜索引擎回的是无关结果），而且慢 2–10 倍。搜索后端与结果页都保持直连；结果页自带逐跳目的地检查
    const DIRECT_BY_DESIGN: Record<string, string> = {
      'skills/web-search/scripts/main.mjs': '搜索后端直连',
    };
    const scripts = [...codeOf.entries()].filter(([f]) => /^skills\/[^/]+\/scripts\/[^/]+\.(mjs|js|cjs)$/.test(f));
    const directCall = (code: string) => /\bfetch\s*\(/.test(code) || /\bundici\b/.test(code);
    const viaShared = (code: string) => /proxy-fetch\.mjs/.test(code);
    expect(scripts.length).toBeGreaterThan(3);   // 前提：扫描范围里确实有技能脚本
    const unexpectedDirect = scripts.filter(([f, code]) => directCall(code) && !(f in DIRECT_BY_DESIGN)).map(([f]) => f);
    const staleExemptions = Object.keys(DIRECT_BY_DESIGN).filter(f => !codeOf.has(f) || !directCall(codeOf.get(f)!));
    const sharedButDirect = scripts.filter(([f, code]) => viaShared(code) && directCall(code)).map(([f]) => f);
    expect({ unexpectedDirect, staleExemptions, sharedButDirect }).toEqual({ unexpectedDirect: [], staleExemptions: [], sharedButDirect: [] });
    // 经共用零件的脚本，登记里写明了这一点
    const viaSharedFiles = scripts.filter(([, code]) => viaShared(code)).map(([f]) => f);
    expect(viaSharedFiles).toEqual(expect.arrayContaining([
      'skills/web-reader/scripts/main.mjs', 'skills/web-digest/scripts/main.mjs', 'skills/arxiv-daily/scripts/main.mjs', 'skills/github-repo-report/scripts/main.mjs',
    ]));
    for (const f of viaSharedFiles) expect(OUTBOUND_EXITS[f]?.guard ?? '', f).toContain('proxy-fetch.mjs');
  });
});

describe('出口清单：任何出口都不关闭证书校验', () => {
  it('前提：证书校验那一遍扫描把示例代码也扫进去了', () => {
    const exampleFiles = [...tlsCodeOf.keys()].filter(f => f.startsWith('examples/'));
    expect(exampleFiles).toContain('examples/policy-analysis/skills/policy-scraper/scripts/scrape.py');
    expect(tlsCodeOf.size).toBeGreaterThan(codeOf.size);
  });

  it('源码、技能脚本与示例里没有"跳过证书校验"的写法（verify=False、rejectUnauthorized:false、curl -k……）', () => {
    const offenders: string[] = [];
    for (const [file, code] of tlsCodeOf) {
      const hit = TLS_OFF.find(re => re.test(code));
      if (hit) offenders.push(`${file}（命中 ${hit.source}）`);
    }
    expect(offenders).toEqual([]);
  });

  it('前提：检查本身认得这些写法（拿几段样例试一下，免得正则写错了还一直绿）', () => {
    const samples = [
      'resp = requests.get(url, timeout=8, verify=False)',
      'const agent = new https.Agent({ rejectUnauthorized: false })',
      'process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0"',
      'urllib3.disable_warnings(urllib3.exceptions.InsecureRequestWarning)',
      'subprocess.run(["wget", "--no-check-certificate", url])',
      'sh -c "curl -k https://example.internal"',
    ];
    for (const s of samples) expect(TLS_OFF.some(re => re.test(s)), s).toBe(true);
    expect(TLS_OFF.some(re => re.test('resp = requests.get(url, timeout=8)'))).toBe(false);
    expect(TLS_OFF.some(re => re.test('const agent = new https.Agent({ ca: pem })'))).toBe(false);
  });
});
