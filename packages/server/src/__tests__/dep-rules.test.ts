import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  checkFile, checkRepo, LAYER_RULES, API_ENTRY_FILES, SETUP_FILE_ALLOW, REPO_ROOT, countScannedFiles,
} from '../../../../scripts/dep-rules.mts';

/**
 * 依赖方向检查（2026-12-23）：scripts/dep-rules.mts 的规则与扫描。
 * 规则表与 AGENTS.md「模块依赖方向」那张表是同一份内容的两处落点——最后一组盯着两边不许走形。
 */

const rules = (file: string, text: string) => checkFile(file, text).map(f => f.rule);

describe('依赖方向：一条 import 该不该报', () => {
  it('底下的层只许引用表里列出的：store 不许碰 kernel；services/config.ts 的例外只给 db.ts 一个文件', () => {
    expect(rules('store/foo.ts', `import { RunEngine } from '../kernel/run-engine.js';`)).toEqual(['DEP-03']);
    // api 同时踩 DEP-01（只有入口能引用）与 DEP-03（不在 store 的"可以引用"之内）；tools 只踩 DEP-03
    expect(rules('store/foo.ts', `import { app } from '../api/index.js';\nimport { t } from '../tools/builtin/fs.js';`)).toEqual(['DEP-01', 'DEP-03', 'DEP-03']);
    // 例外：数据目录在哪，由这一个文件问 config
    expect(rules('store/db.ts', `import { resolveDataDir } from '../services/config.js';`)).toEqual([]);
    expect(rules('store/other.ts', `import { resolveDataDir } from '../services/config.js';`)).toEqual(['DEP-03']);
    expect(rules('store/run-store.ts', `import type { ChatUsage } from '../providers/types.js';\nimport { X } from '../types/index.js';`)).toEqual([]);
    // 同一层内部互相引用不算违规（否则全仓库都是误报，检查没法用）
    expect(rules('store/db.ts', `import { x } from './schema.js';\nimport { y } from './migrations/index.js';`)).toEqual([]);
    expect(rules('kernel/run-engine.ts', `import { d } from './graph/dsl.js';`)).toEqual([]);
  });

  it('providers 是最底下的一层：只许引用 types', () => {
    expect(rules('providers/openai-compat.ts', `import type { ChatRequest } from './types.js';\nimport { withRetry } from './retry.js';`)).toEqual([]);
    expect(rules('providers/anthropic.ts', `import { config } from '../services/config.js';`)).toEqual(['DEP-02']);
    expect(rules('providers/anthropic.ts', `import { db } from '../store/index.js';`)).toEqual(['DEP-02']);
  });

  it('security 与 event：security 可以问 services 要策略，event 可以落库；都不许往上碰 kernel / api', () => {
    expect(rules('security/outbound-policy.ts', `import { policy } from '../services/http-fetch-policy.js';`)).toEqual([]);
    expect(rules('security/self-stamp.ts', `import { runEngine } from '../kernel/run-engine.js';`)).toEqual(['DEP-04']);
    expect(rules('event/store.ts', `import { db } from '../store/index.js';\nimport type { E } from '../types/index.js';`)).toEqual([]);
    expect(rules('event/bus.ts', `import { svc } from '../services/x.js';`)).toEqual(['DEP-05']);
  });

  it('skill-runtime / services / kernel：只管表里禁的那几层，引用别的不管', () => {
    expect(rules('skill-runtime/skill-executor.ts', `import { c } from '../services/config.js';\nimport { e } from '../event/index.js';`)).toEqual([]);
    expect(rules('skill-runtime/skill-executor.ts', `import { r } from '../kernel/run-engine.js';`)).toEqual(['DEP-06']);
    expect(rules('services/llm-client.ts', `import { e } from '../kernel/run-engine.js';\nimport { t } from '../tools/builtin/fs.js';`)).toEqual([]);
    expect(rules('services/llm-client.ts', `import { d } from '../cli/doctor.js';`)).toEqual(['DEP-07']);
    expect(rules('kernel/run-engine.ts', `import { s } from '../services/x.js';\nimport { t } from '../tools/x.js';\nimport { p } from '../providers/types.js';`)).toEqual([]);
    expect(rules('kernel/run-engine.ts', `import { d } from '../cli/doctor.js';`)).toEqual(['DEP-08']);
  });

  it('api/ 在最上面：只有两个入口文件能引用它；别的文件（包括直接放在 src/ 下的）都不行', () => {
    expect(rules('index.ts', `import { registerApiRoutes } from './api/index.js';`)).toEqual([]);
    expect(rules('embedded.ts', `import { makeWsOriginGuard } from './api/ws-origin.js';`)).toEqual([]);
    expect(rules('index.ts', `import { x } from './services/x.js';`)).toEqual([]);
    expect(rules('other-root.ts', `import { x } from './api/index.js';`)).toEqual(['DEP-01']);
    expect(rules('tools/builtin/fs.ts', `import { x } from '../../api/index.js';`)).toEqual(['DEP-01']);
    expect(rules('mcp/x.ts', `import { x } from '../api/index.js';`)).toEqual(['DEP-01']);
  });

  it('统一前置 / 收尾文件只许引用 Node 内置模块和 address-resolver（REG-62：前置文件跑在测试设环境变量之前）', () => {
    const ok = `import { mkdtempSync } from 'node:fs';\nimport { tmpdir } from 'node:os';\nimport { join } from 'node:path';\nimport { setAddressResolver } from './security/address-resolver.js';\nimport { rmSync } from 'node:fs/promises';`;
    expect(rules('test-setup.ts', ok)).toEqual([]);
    expect(rules('test-teardown.ts', `import { readdirSync, rmSync, statSync } from 'node:fs';\nimport { tmpdir } from 'node:os';\nimport { join } from 'node:path';`)).toEqual([]);
    // 读环境变量的模块：config 在 import 时就读
    expect(rules('test-setup.ts', `import { config } from './services/config.js';`)).toEqual(['DEP-09']);
    // 第三方包也不行——它们可能在 import 时读环境变量
    expect(rules('test-setup.ts', `import x from 'some-package';`)).toEqual(['DEP-09']);
    // 例外只给这两个文件：别的测试辅助文件引用 config 不归这条管
    expect(rules('test-helpers.ts', `import { config } from './services/config.js';`)).toEqual([]);
  });

  it('写法都认：export … from、动态 import、import type、副作用 import；字符串里的不算', () => {
    expect(rules('store/a.ts', `export * from '../kernel/x.js';`)).toEqual(['DEP-03']);
    expect(rules('store/b.ts', `const m = await import('../kernel/x.js');`)).toEqual(['DEP-03']);
    expect(rules('store/c.ts', `import type { X } from '../kernel/x.js';`)).toEqual(['DEP-03']);
    expect(rules('store/d.ts', `import '../kernel/polyfill.js';`)).toEqual(['DEP-03']);
    expect(rules('store/e.ts', "const s = \"from '../kernel/x.js'\";   // 注释里的 from '../api/y.js' 不算")).toEqual([]);
  });

  it('行号从 1 数、按文件里的位置；指向 src/ 之外（上级目录的文件）的不算分层', () => {
    const text = `import { db } from './index.js';\n\nimport { x } from '../kernel/x.js';\nimport { version } from '../../../../package.json';`;
    const findings = checkFile('store/a.ts', text);
    expect(findings.map(f => [f.rule, f.line])).toEqual([['DEP-03', 3]]);
    expect(findings[0].file).toBe('store/a.ts');
    // 报错信息要说清：谁、引用了谁、哪条规则、去哪儿看
    expect(findings[0].message).toContain('store/');
    expect(findings[0].message).toContain('kernel/');
    expect(findings[0].message).toContain('DEP-03');
    expect(findings[0].message).toContain('AGENTS.md');
    expect(rules('store/e.ts', `import { version } from '../../../../package.json';`)).toEqual([]);
  });

  it('同一条 import 同时踩两条规则时两条都报（两条规则各防一类事，不能互相掩护掉）', () => {
    expect(rules('services/x.ts', `import { app } from '../api/index.js';`)).toEqual(['DEP-01', 'DEP-07']);
  });
});

describe('依赖方向：规则表与工作规矩里的表是同一份', () => {
  const rowOf = (layer: string): string[] => {
    const line = readFileSync(join(REPO_ROOT, 'AGENTS.md'), 'utf-8').split(/\r?\n/).find(l => l.startsWith(`| \`${layer}/\``));
    expect(line, `AGENTS.md 里应有 ${layer}/ 这一行`).toBeDefined();
    return line!.split('|').slice(1, -1).map(c => c.trim());
  };
  const dirs = (cell: string) => [...cell.matchAll(/`([^`]+)\/`/g)].map(m => `${m[1]}/`).sort();

  it('每一层"可以 / 不许引用"的名字与 AGENTS.md 表里的逐字一致（改一处不改另一处 → 红）', () => {
    for (const rule of LAYER_RULES) {
      const [, allowCell, denyCell] = rowOf(rule.layer);
      const want = ('allow' in rule ? [...rule.allow!] : [...rule.deny!]).sort().map(x => `${x}/`);
      const got = dirs('allow' in rule ? allowCell : denyCell);
      expect(got, `${rule.layer}：${'allow' in rule ? '可以引用' : '不许引用'}`).toEqual(want);
    }
  });

  it('入口文件清单与规矩里写的一致', () => {
    const text = readFileSync(join(REPO_ROOT, 'AGENTS.md'), 'utf-8');
    for (const f of API_ENTRY_FILES) expect(text).toContain(`\`src/${f}\``);
  });
});

describe('依赖方向：对目录的扫描', () => {
  let root: string;
  const write = (rel: string, text: string) => {
    mkdirSync(join(root, rel, '..'), { recursive: true });
    writeFileSync(join(root, rel), text, 'utf-8');
  };
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'coral-dep-rules-'));
    const src = 'packages/server/src/';
    write(`${src}providers/ok.ts`, `import type { X } from '../types/index.js';\n`);
    write(`${src}store/bad.ts`, `import { x } from '../kernel/run-engine.js';\n`);
    write(`${src}kernel/via-api.ts`, `import { app } from '../api/index.js';\nimport { z } from '../services/a.js';\n`);
    write(`${src}index.ts`, `import { registerApiRoutes } from './api/index.js';\n`);
    write(`${src}api/index.ts`, `import { x } from '../kernel/run-engine.js';\n`);
    // 测试文件不查：它们本来就要把各层拼起来
    write(`${src}kernel/__tests__/x.test.ts`, `import { app } from '../../api/index.js';\n`);
    write(`${src}kernel/foo.test.ts`, `import { app } from '../api/index.js';\n`);
    // 不是 TypeScript 的不管
    write(`${src}kernel/notes.md`, `import { app } from '../api/index.js';\n`);
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it('逐个文件扫 .ts：违规的每条报一行，带仓库相对路径与行号；测试文件与别的格式不查', () => {
    const got = checkRepo(root).map(f => `${f.file}:${f.line} ${f.rule}`).sort();
    expect(got).toEqual([
      'packages/server/src/kernel/via-api.ts:1 DEP-01',
      'packages/server/src/kernel/via-api.ts:1 DEP-08',
      'packages/server/src/store/bad.ts:1 DEP-03',
    ]);
    expect(countScannedFiles(root)).toBe(5);
  });

  it('当前仓库：没有违反依赖方向的 import（前提：确实扫到了源码，而不是空目录）', () => {
    // 前提：规则表齐、前置文件的例外清单就是规矩里写的那一个
    expect(LAYER_RULES.map(r => r.id)).toEqual(['DEP-02', 'DEP-03', 'DEP-04', 'DEP-05', 'DEP-06', 'DEP-07', 'DEP-08']);
    expect(SETUP_FILE_ALLOW).toEqual(['./security/address-resolver.js']);
    expect(countScannedFiles(REPO_ROOT)).toBeGreaterThan(100);
    expect(checkRepo(REPO_ROOT)).toEqual([]);
  });
});
