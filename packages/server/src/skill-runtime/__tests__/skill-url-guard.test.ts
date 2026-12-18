import { describe, it, expect, afterAll, afterEach } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

/**
 * 带 URL 入参的脚本技能也要过出站检查（2026-12-17）：web-reader / web-digest 这类技能自己发请求，
 * 不走 http_fetch；模型把本机管理接口的地址当 URL 传进去，同样读得到不该读的东西。
 * 检查放在统一执行入口：脚本进程根本不会被拉起。
 */

const tmp = mkdtempSync(join(tmpdir(), 'coral-skill-url-guard-'));
process.env.DATABASE_PATH = join(tmp, 'exec.db');   // 必须在首次 import（→ event-bus → store）之前设置

const { FilesystemSkillRegistry } = await import('../filesystem-registry.js');
const { SkillExecutor } = await import('../skill-executor.js');
const { closeDb } = await import('../../store/index.js');
const { setHttpFetchPolicyForTests } = await import('../../services/http-fetch-policy.js');

const MARKER = join(tmp, 'script-ran.txt');

async function setup() {
  const skillsDir = join(tmp, 'skills');
  const make = (name: string, mode: 'script' | 'hybrid' | 'llm_only', schema: string) => {
    const dir = join(skillsDir, name);
    mkdirSync(join(dir, 'scripts'), { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), [
      '---', `name: ${name}`, 'version: "1.0.0"', 'description: "fetches whatever url it is given"',
      `execution_mode: ${mode}`, 'script_entry: scripts/main.js', 'script_runtime: node', 'script_timeout_ms: 15000',
      schema, '---', '', `# ${name}`, '',
    ].join('\n'), 'utf-8');
    writeFileSync(join(dir, 'scripts', 'main.js'),
      `require('node:fs').writeFileSync(${JSON.stringify(MARKER)}, 'ran'); process.stdout.write(JSON.stringify({ ok: true }));`, 'utf-8');
  };
  make('t-fetch-one', 'script', 'input_schema:\n  type: object\n  properties:\n    url: { type: string }');
  make('t-fetch-many', 'script', 'input_schema:\n  type: object\n  properties:\n    urls: { type: array }');
  make('t-fetch-hybrid', 'hybrid', 'input_schema:\n  type: object\n  properties:\n    url: { type: string }');
  const registry = new FilesystemSkillRegistry(skillsDir);
  await registry.reloadAll();
  return new SkillExecutor(registry);
}

afterEach(() => { setHttpFetchPolicyForTests(null); rmSync(MARKER, { force: true }); });
afterAll(() => { closeDb(); rmSync(tmp, { recursive: true, force: true }); });

const ctx = { taskId: 'task-guard', agentId: 'main', abortSignal: new AbortController().signal };

describe('脚本技能的 URL 入参检查', () => {
  it('前提：公网地址照常执行（脚本真的跑了）', async () => {
    const executor = await setup();
    const r = await executor.execute({ skillName: 't-fetch-one', input: { url: 'https://example.com/' }, context: ctx });
    expect(r.success).toBe(true);
    expect(existsSync(MARKER)).toBe(true);
  });

  it('单个 URL 指向本机 → 拒绝执行，脚本进程没有被拉起', async () => {
    const executor = await setup();
    const r = await executor.execute({ skillName: 't-fetch-one', input: { url: 'http://127.0.0.1:3001/api/memory' }, context: ctx });
    expect(r.success).toBe(false);
    expect(r.error?.code).toBe('PRIVATE_ADDRESS_BLOCKED');
    expect(existsSync(MARKER)).toBe(false);
  });

  it('URL 列表里混了一个内网地址 → 整次拒绝，脚本没有被拉起', async () => {
    const executor = await setup();
    const r = await executor.execute({ skillName: 't-fetch-many', input: { urls: ['https://example.com/', 'http://192.168.1.5/'] }, context: ctx });
    expect(r.success).toBe(false);
    expect(r.error?.code).toBe('PRIVATE_ADDRESS_BLOCKED');
    expect(existsSync(MARKER)).toBe(false);
  });

  it('混合模式的技能同样检查', async () => {
    const executor = await setup();
    const r = await executor.execute({ skillName: 't-fetch-hybrid', input: { url: 'http://localhost:3001/' }, context: ctx });
    expect(r.success).toBe(false);
    expect(r.error?.code).toBe('PRIVATE_ADDRESS_BLOCKED');
    expect(existsSync(MARKER)).toBe(false);
  });

  it('入参里没有网址的技能不受影响', async () => {
    const executor = await setup();
    const r = await executor.execute({ skillName: 't-fetch-many', input: { urls: ['天气', '股票'] }, context: ctx });
    expect(r.success).toBe(true);
    expect(existsSync(MARKER)).toBe(true);
  });

  it('总开关打开后放行', async () => {
    setHttpFetchPolicyForTests({ allowPrivate: true, allowedHosts: [] });
    const executor = await setup();
    const r = await executor.execute({ skillName: 't-fetch-one', input: { url: 'http://127.0.0.1:3001/' }, context: ctx });
    expect(r.success).toBe(true);
    expect(existsSync(MARKER)).toBe(true);
  });
});
