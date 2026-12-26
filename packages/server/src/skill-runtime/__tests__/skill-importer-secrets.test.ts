import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'node:path';
import { importSkills, type ImportReport } from '../skill-importer.js';

/**
 * 导入技能时拒收密钥（2026-12-25）：第三方技能包里带 .env、私钥、或脚本里写死的密钥，以前会原样进技能库——
 * 那是模型与脚本都够得着的地方，进了公开仓库还会被体检拦下。
 * 现在导入前查一遍：文件名一看就像密钥的、正文里有密钥形态的 → 这个技能拒收，什么都没写入；
 * 报错只说"哪个文件、哪一行、哪一类"，绝不回显内容；确认是误报可以显式 allowSecrets。
 * 判法与仓库公开内容体检同源（security/secret-shapes.ts）：测试文件里要有长得像密钥的假值，所以测试文件不查正文。
 */

const tmp = mkdtempSync(join(tmpdir(), 'coral-import-secrets-'));
const srcRoot = join(tmp, 'src');
const skillsRoot = join(tmp, 'skills');
// 假密钥在测试里拼出来
const FAKE_KEY = `sk-${'a1b2c3d4'.repeat(4)}`;
const SKILL = (name: string, body = '做一件事。') => `---\nname: ${name}\ndescription: ${name} 的说明\n---\n\n# ${name}\n\n${body}\n`;
type File = [rel: string, content: string | Buffer];

/** 造一个技能目录（清单 + 附属文件） */
const make = (name: string, files: File[] = [], body = '做一件事。') => {
  const dir = join(srcRoot, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), SKILL(name, body), 'utf-8');
  for (const [rel, content] of files) {
    mkdirSync(join(dir, rel, '..'), { recursive: true });
    writeFileSync(join(dir, rel), content);
  }
  return dir;
};
/** 往已有的源技能目录里再加一个文件 */
const addFile = (name: string, rel: string, content: string | Buffer) => {
  mkdirSync(join(srcRoot, name, rel, '..'), { recursive: true });
  writeFileSync(join(srcRoot, name, rel), content);
};
const run = (dir: string, extra: Record<string, unknown> = {}) => importSkills(dir, { skillsDir: skillsRoot, ...extra });
const reportOf = (reports: ImportReport[], name: string) => {
  const r = reports.find(x => x.skillName === name);
  if (!r) throw new Error(`没有 ${name} 的导入报告`);
  return r;
};

beforeAll(() => {
  mkdirSync(skillsRoot, { recursive: true });
  make('has-dotenv', [['.env', 'LLM_API_KEY=<填你的密钥>\n']]);
  make('key-in-script', [['scripts/main.py', `import os\n\nAPI_KEY = "${FAKE_KEY}"\n`]]);
  make('key-in-manifest', [], '密钥在这：\n```\n-----BEGIN RSA PRIVATE KEY-----\nMIIB\n-----END RSA PRIVATE KEY-----\n``');
  make('dot-env-example-placeholder', [['.env.example', 'LLM_API_KEY=<填你的密钥>\n']]);
  make('dot-env-example-real', [['.env.example', `LLM_API_KEY=${FAKE_KEY}\n`]]);
  make('binary-and-tests', [
    ['assets/logo.png', Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]), Buffer.from(FAKE_KEY)])],
    ['__tests__/fixtures.test.ts', `const key = '${FAKE_KEY}';\n`],
    ['__tests__/README.md', '说明'],
  ]);
  make('dotenv-in-tests', [['__tests__/fixtures/.env', 'A=1\n']]);
  make('too-big-to-scan', [['notes/big.txt', `${'x'.repeat(1200 * 1024)}\n${FAKE_KEY}\n`]]);
  make('clean-skill', [['reference.md', '# 说明']]);
  make('nested-secret', [['config/prod.yaml', `model:\n  api_key: ${FAKE_KEY}\n`]]);
});
afterAll(() => rmSync(tmp, { recursive: true, force: true, maxRetries: 5 }));

describe('导入技能时拒收密钥', () => {
  it('根目录有 .env（哪怕里面只有占位符）→ 拒收；技能目录没有建出来；报错点名文件与类别', async () => {
    const r = reportOf(await run(join(srcRoot, 'has-dotenv')), 'has-dotenv');
    expect(r.status).toBe('failed');
    expect(r.error).toContain('.env');
    expect(r.error).toContain('环境变量文件');
    expect(existsSync(join(skillsRoot, 'has-dotenv'))).toBe(false);
  });

  it('脚本里写死的密钥 → 拒收；报错说"哪个文件、第几行、哪一类"，但不回显密钥本身', async () => {
    const r = reportOf(await run(join(srcRoot, 'key-in-script')), 'key-in-script');
    expect(r.status).toBe('failed');
    expect(r.error).toContain('scripts/main.py');
    expect(r.error).toContain('第 3 行');
    expect(r.error).toContain('模型服务密钥');
    expect(r.error).not.toContain(FAKE_KEY);
    expect(existsSync(join(skillsRoot, 'key-in-script'))).toBe(false);
  });

  it('清单正文里的私钥块、子目录配置文件里的密钥 → 同样拒收', async () => {
    const manifest = reportOf(await run(join(srcRoot, 'key-in-manifest')), 'key-in-manifest');
    expect(manifest.status).toBe('failed');
    expect(manifest.error).toContain('SKILL.md');
    expect(manifest.error).toContain('私钥');
    expect(manifest.error).toContain('第 10 行');     // 清单：frontmatter 4 行 + 空行 + 标题 + 空行 + 正文两行之后
    expect(manifest.error).not.toContain('MIIB');
    const nested = reportOf(await run(join(srcRoot, 'nested-secret')), 'nested-secret');
    expect(nested.status).toBe('failed');
    expect(nested.error).toContain('config/prod.yaml');
    expect(nested.error).toContain('第 2 行');
  });

  it('模板里只有占位符 → 照常导入；模板里是真密钥的形态 → 拒收', async () => {
    const ok = reportOf(await run(join(srcRoot, 'dot-env-example-placeholder')), 'dot-env-example-placeholder');
    expect(ok.status).toBe('imported');
    expect(existsSync(join(skillsRoot, 'dot-env-example-placeholder', '.env.example'))).toBe(true);
    const bad = reportOf(await run(join(srcRoot, 'dot-env-example-real')), 'dot-env-example-real');
    expect(bad.status).toBe('failed');
    expect(bad.error).toContain('.env.example');
  });

  it('二进制文件不查正文、测试文件不查正文（和公开体检同一条豁免）→ 照常导入；但测试目录里的 .env 照样拒收', async () => {
    const ok = reportOf(await run(join(srcRoot, 'binary-and-tests')), 'binary-and-tests');
    expect(ok.status).toBe('imported');
    expect(ok.copiedFiles).toContain('assets/logo.png');
    expect(ok.copiedFiles).toContain('__tests__/fixtures.test.ts');
    const bad = reportOf(await run(join(srcRoot, 'dotenv-in-tests')), 'dotenv-in-tests');
    expect(bad.status).toBe('failed');
    expect(bad.error).toContain('__tests__/fixtures/.env');
  });

  it('超过 1MB 的文本文件不查正文，但要说一声（不悄悄放过）', async () => {
    const r = reportOf(await run(join(srcRoot, 'too-big-to-scan')), 'too-big-to-scan');
    expect(r.status).toBe('imported');
    expect(r.warnings.some(w => w.includes('notes/big.txt') && w.includes('未查密钥'))).toBe(true);
  });

  it('确认是误报：allowSecrets → 照常导入，并留一条提醒', async () => {
    const r = reportOf(await run(join(srcRoot, 'key-in-script'), { allowSecrets: true }), 'key-in-script');
    expect(r.status).toBe('imported');
    expect(r.warnings.some(w => w.includes('未查密钥'))).toBe(true);
    expect(readFileSync(join(skillsRoot, 'key-in-script', 'scripts', 'main.py'), 'utf-8')).toContain(FAKE_KEY);
  });

  it('覆盖已有的技能时被拒收 → 原来那份一字不动', async () => {
    const first = reportOf(await run(join(srcRoot, 'clean-skill')), 'clean-skill');
    expect(first.status).toBe('imported');
    const before = readFileSync(join(skillsRoot, 'clean-skill', 'SKILL.md'), 'utf-8');
    addFile('clean-skill', 'scripts/x.py', `KEY = "${FAKE_KEY}"\n`);
    const second = reportOf(await run(join(srcRoot, 'clean-skill'), { overwrite: true }), 'clean-skill');
    expect(second.status).toBe('failed');
    expect(readFileSync(join(skillsRoot, 'clean-skill', 'SKILL.md'), 'utf-8')).toBe(before);
    expect(existsSync(join(skillsRoot, 'clean-skill', 'scripts', 'x.py'))).toBe(false);
  });

  it('报告里绝不回显命中的内容（全部报告拼起来也不含密钥）；确实有被拒收的', async () => {
    const reports = await run(srcRoot);
    const text = JSON.stringify(reports);
    expect(text).not.toContain(FAKE_KEY);
    expect(text).not.toContain('MIIB');
    // 前提：确实有被拒收的（否则"不含密钥"只是因为什么都没查到）
    expect(reports.filter(r => r.status === 'failed' && /疑似密钥/.test(r.error ?? '')).length).toBeGreaterThanOrEqual(5);
  });
});
