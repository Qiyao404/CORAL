import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, readdirSync, existsSync } from 'fs';
import { join, resolve } from 'path';
import { tmpdir } from 'os';
import { MemoryService } from '../memory-service.js';
import { appendToMemory, mergeInto, undoLastMerge } from '../memory-router.js';
import { makeMemoryTools } from '../../tools/builtin/memory.js';
import { httpFetchTool } from '../../tools/builtin/http.js';
import { makeSkillTool } from '../../tools/skill-tool.js';
import { makeToolContext } from '../../tools/types.js';
import { parseSkillMd } from '../../skill-runtime/skill-resolver.js';

/**
 * 第二档里"量完值得做"的四样（2026-12-03）：
 *  ① 强制标来源：本次运行读过外部内容（网页 / 搜索结果）时，不交代来源的新记忆按外部记
 *  ② 写记忆前掩码密钥（确定性规则；实测现有记忆库里 0 条密钥，属预防）
 *  ③ memory_write 覆盖既有文件前先备份（蒸馏合并、改写、删除都会备份，覆盖此前是唯一例外）
 *  ④ 撤销上一次记忆整理（整理 = 多个文件合并成一个；此前只能靠手工去 .history 里找回）
 */

let dir: string;
let memDir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'coral-mem-tier2-'));
  memDir = join(dir, 'memory');
});
afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});

function tools(svc: MemoryService) {
  const [read, write, search] = makeMemoryTools(svc).slice(1);
  return { read, write, search };
}
const sawWeb = () => makeToolContext({ runState: new Map<string, unknown>([['external.read', true]]) });
const mergeLLM = {
  chat: async () => ({ content: '# 合并\n' + Array.from({ length: 40 }, (_, i) => `- 第 ${i} 条内容原样保留`).join('\n') }),
};
const historyFiles = () => (existsSync(join(memDir, '.history')) ? readdirSync(join(memDir, '.history')) : []);

describe('① 强制标来源：本次运行读过外部内容时，不交代来源的新记忆按外部记', () => {
  it('运行里有"读过外部内容"的记号、模型没交代来源 → 按外部记（标来源、未审），返回里说明原因', async () => {
    const svc = new MemoryService(memDir);
    const { write } = tools(svc);
    const r = await write.invoke({ name: 'notes.md', content: '# 备注\n- 从某个网页读到的一条' }, sawWeb());
    expect(r.ok).toBe(true);
    expect(svc.read('notes.md')!.source).toBe('external');
    expect(svc.read('notes.md')!.trust).toBe('unreviewed');
    expect(String((r.data as any).note ?? '') + JSON.stringify(r.data)).toContain('外部');
  });

  it('运行里没有这个记号 → 不受影响（沿用第一档的规则：新建未审、不标来源）', async () => {
    const svc = new MemoryService(memDir);
    const { write } = tools(svc);
    await write.invoke({ name: 'notes.md', content: '- 自己整理的一条' }, makeToolContext());
    expect(svc.read('notes.md')!.source).toBeUndefined();
    expect(svc.read('notes.md')!.trust).toBe('unreviewed');
  });

  it('模型明确说是用户说的（source=user）→ 不按外部记', async () => {
    const svc = new MemoryService(memDir);
    const { write } = tools(svc);
    await write.invoke({ name: 'prefs.md', content: '- 用户说的偏好', source: 'user' }, sawWeb());
    expect(svc.read('prefs.md')!.source).toBeUndefined();
  });

  it('模型明确说是自己推断的（source=inferred）→ 不按外部记', async () => {
    const svc = new MemoryService(memDir);
    const { write } = tools(svc);
    await write.invoke({ name: 'prefs.md', content: '- 自己推断的一条', source: 'inferred' }, sawWeb());
    expect(svc.read('prefs.md')!.source).toBeUndefined();
  });

  it('先被按外部记了，之后模型带 source=user 重写 → 外部标记被摘掉', async () => {
    const svc = new MemoryService(memDir);
    const { write } = tools(svc);
    await write.invoke({ name: 'prefs.md', content: '- 某条偏好' }, sawWeb());
    expect(svc.read('prefs.md')!.source).toBe('external');
    const r = await write.invoke({ name: 'prefs.md', content: '- 用户亲口说的偏好', overwrite: true, source: 'user' }, sawWeb());
    expect(r.ok).toBe(true);
    expect(svc.read('prefs.md')!.source).toBeUndefined();
    expect(readFileSync(join(memDir, 'prefs.md'), 'utf-8')).not.toContain('<!-- source: external -->');
    expect(svc.read('prefs.md')!.trust).toBe('unreviewed'); // 摘掉的是来源标记，不是"未审"
  });

  it('用户手写的页（没有任何标记）+ 模型带 source=user 重写时把"外部来源"标记行抄进了内容 → 标记被摘掉（声明以模型为准）', async () => {
    const svc = new MemoryService(memDir);
    svc.write('user-preferences.md', '# 偏好\n- 中文回复');
    const { write } = tools(svc);
    const r = await write.invoke({ name: 'user-preferences.md', content: '<!-- source: external -->\n\n# 偏好\n- 中文回复\n- 新的一条', overwrite: true, source: 'user' }, sawWeb());
    expect(r.ok).toBe(true);
    expect(svc.read('user-preferences.md')!.source).toBeUndefined();
    expect(readFileSync(join(memDir, 'user-preferences.md'), 'utf-8')).not.toContain('<!-- source: external -->');
    expect(svc.read('user-preferences.md')!.content).toContain('- 新的一条');
  });

  it('往已有文件合并更新时不交代来源 → 沿用原文件的来源状态，不因为运行读过网页就给整个文件标外部', async () => {
    const svc = new MemoryService(memDir);
    svc.write('user-preferences.md', '# 偏好\n- 中文回复');
    const { write } = tools(svc);
    await write.invoke({ name: 'user-preferences.md', content: '# 偏好\n- 中文回复\n- 新的一条', overwrite: true }, sawWeb());
    expect(svc.read('user-preferences.md')!.source).toBeUndefined();
  });

  it('http_fetch 成功带回网页内容后，本次运行的记号被置上', async () => {
    vi.stubGlobal('fetch', async () => new Response('<!doctype html><html><body><p>一段网页正文</p></body></html>', { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } }));
    const runState = new Map<string, unknown>();
    const r = await httpFetchTool.invoke({ url: 'https://example.com/a-page' }, makeToolContext({ runState }));
    expect(r.ok).toBe(true);
    expect(runState.get('external.read')).toBe(true);
    expect(httpFetchTool.effects?.fetchesExternalContent).toBe(true);
  });

  it('声明了"会带回外部内容"的技能工具执行成功后置上记号；没声明的不会', async () => {
    const executor = { execute: async () => ({ success: true, data: { results: ['一条搜索结果'] } }) } as any;
    const base = { name: 'demo', version: '1.0.0', description: '演示', domain: 'tools', capabilities: [], inputSchema: {}, outputSchema: {}, executionMode: 'script', humanGate: false, estimatedDurationMs: 1, costLevel: 'low', status: 'stable', tags: [], skillDirPath: dir } as any;
    const withWeb = new Map<string, unknown>();
    await makeSkillTool({ ...base, bringsExternalContent: true }, executor).invoke({}, makeToolContext({ runState: withWeb }) as any);
    expect(withWeb.get('external.read')).toBe(true);
    const withoutWeb = new Map<string, unknown>();
    await makeSkillTool(base, executor).invoke({}, makeToolContext({ runState: withoutWeb }) as any);
    expect(withoutWeb.get('external.read')).toBeUndefined();
  });

  it('联网搜索技能的清单里声明了 brings_external_content，解析后能读到', () => {
    const skillDir = resolve(process.cwd(), '../../skills/web-search');
    const text = readFileSync(join(skillDir, 'SKILL.md'), 'utf-8');
    expect(text.slice(0, 600)).toContain('brings_external_content: true');
    expect(parseSkillMd(skillDir)?.bringsExternalContent).toBe(true);
  });
});

describe('② 写记忆前掩码密钥', () => {
  it('常见密钥形态被替换成占位符，原值不落盘', () => {
    const svc = new MemoryService(memDir);
    const secrets = [
      // 假样例用拼接写法，避免被密钥形态扫描误报
      'sk-' + 'abcdefghijklmnopqrstuvwxyz0123456789',
      'ghp_' + 'a1b2c3d4e5'.repeat(4),
      'AKIAABCDEFGHIJ123456',
      'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
    ];
    const content = ['# 接口备注', '- 备用密钥一: ' + secrets[0], '- 仓库令牌是 ' + secrets[1], '- 云凭据 ' + secrets[2], '- 请求头 Authorization: ' + secrets[3], '- 一句正常的话'];
    svc.write('secrets.md', content.join('\n'));
    const stored = readFileSync(join(memDir, 'secrets.md'), 'utf-8');
    for (const s of secrets) expect(stored).not.toContain(s);
    expect(stored).toContain('[已脱敏]');
    expect(stored).toContain('- 一句正常的话');
    expect(stored).toContain('# 接口备注');
  });

  it('赋值形态的密钥（api_key / password / token）只掩掉值', () => {
    const svc = new MemoryService(memDir);
    svc.write('cfg.md', '- 部署要用 api_key=AK9f3b2c1d4e5f6g7h8i9j0k1l2m3n4o5p6 以及 password: hunter2hunter2hunter2\n- 接口地址 https://api.example.com/v1');
    const stored = readFileSync(join(memDir, 'cfg.md'), 'utf-8');
    expect(stored).toContain('api_key=[已脱敏]');
    expect(stored).toContain('password: [已脱敏]');
    expect(stored).not.toContain('AK9f3b2c1d4e5f6g7h8i9j0k1l2m3n4o5p6');
    expect(stored).toContain('https://api.example.com/v1');
  });

  it('正常内容不受影响（包括 40 位的提交哈希、普通的短标识）', () => {
    const svc = new MemoryService(memDir);
    const text = '# 约定\n- 提交规范参考 a1b2c3d4e5f60718293a4b5c6d7e8f9012345678 这一次的写法\n- 任务编号 task-12345\n- 一句话里有 sk-短词 也别动';
    svc.write('norm.md', text);
    expect(readFileSync(join(memDir, 'norm.md'), 'utf-8')).toContain('a1b2c3d4e5f60718293a4b5c6d7e8f9012345678');
    expect(readFileSync(join(memDir, 'norm.md'), 'utf-8')).toContain('sk-短词');
    expect(readFileSync(join(memDir, 'norm.md'), 'utf-8')).not.toContain('[已脱敏]');
  });
});

describe('③ memory_write 覆盖既有文件前先备份', () => {
  it('覆盖之后 .history 里有一份旧内容', async () => {
    const svc = new MemoryService(memDir);
    svc.write('notes.md', '# 备注\n- 旧的一条');
    const { write } = tools(svc);
    await write.invoke({ name: 'notes.md', content: '# 备注\n- 新的一条', overwrite: true }, makeToolContext());
    const backups = historyFiles().filter((f) => f.endsWith('--notes.md'));
    expect(backups).toHaveLength(1);
    expect(readFileSync(join(memDir, '.history', backups[0]), 'utf-8')).toContain('旧的一条');
  });

  it('backup() 同一毫秒内对同一文件备份两次：两份都保留，后一份不覆盖前一份（CI 的快机器上真实发生过）', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-12-03T07:45:31.910Z'));
      const svc = new MemoryService(memDir);
      svc.write('x.md', '第一版');
      const p1 = svc.backup('x.md');
      svc.write('x.md', '第二版');
      const p2 = svc.backup('x.md');
      expect(p1).not.toBeNull();
      expect(p2).not.toBeNull();
      expect(p1).not.toBe(p2);
      expect(readFileSync(p1!, 'utf-8')).toBe('第一版');
      expect(readFileSync(p2!, 'utf-8')).toBe('第二版');
    } finally {
      vi.useRealTimers();
    }
  });

  it('新建文件不产生备份', async () => {
    const svc = new MemoryService(memDir);
    const { write } = tools(svc);
    await write.invoke({ name: 'fresh.md', content: '- 内容' }, makeToolContext());
    expect(historyFiles().filter((f) => f.endsWith('--fresh.md'))).toHaveLength(0);
  });
});

describe('④ 撤销上一次记忆整理', () => {
  it('整理后撤销：被并入的文件回来、目标文件回到整理前的样子', async () => {
    const svc = new MemoryService(memDir);
    svc.write('a.md', '# 甲\n- 来自甲的一条');
    svc.write('b.md', '# 乙\n- 来自乙的一条');
    await mergeInto(svc, mergeLLM as any, ['a.md', 'b.md'], 'a.md');
    expect(svc.exists('b.md')).toBe(false);
    expect(svc.read('a.md')!.content).toContain('合并');

    const r = undoLastMerge(svc);
    expect(r.undone).toBe(true);
    expect(r.restored).toEqual(['b.md']);
    expect(svc.read('b.md')!.content).toContain('来自乙的一条');
    expect(svc.read('a.md')!.content).toContain('来自甲的一条');
    expect(svc.read('a.md')!.content).not.toContain('合并');
  });

  it('合并和撤销落在同一毫秒：撤销前的安全备份不会盖掉"合并前的备份"，目标文件能真正回到合并前（CI 的快机器上真实发生过）', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-12-03T07:45:31.910Z'));
      const svc = new MemoryService(memDir);
      svc.write('a.md', '# 甲\n- 来自甲的一条');
      svc.write('b.md', '# 乙\n- 来自乙的一条');
      await mergeInto(svc, mergeLLM as any, ['a.md', 'b.md'], 'a.md');
      const r = undoLastMerge(svc);
      expect(r.undone).toBe(true);
      expect(svc.read('a.md')!.content).toContain('来自甲的一条');
      expect(svc.read('a.md')!.content).not.toContain('合并');
      expect(svc.read('b.md')!.content).toContain('来自乙的一条');
    } finally {
      vi.useRealTimers();
    }
  });

  it('同一毫秒内对同一目标合并两次：两次的清单和"合并前备份"各自保留，能依次撤销两步', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-12-03T07:45:31.910Z'));
      const svc = new MemoryService(memDir);
      svc.write('a.md', '# 甲\n- 甲一');
      svc.write('b.md', '# 乙\n- 乙一');
      svc.write('c.md', '# 丙\n- 丙一');
      const pad = Array.from({ length: 40 }, (_, i) => `- 第 ${i} 条内容原样保留`).join('\n');
      await mergeInto(svc, { chat: async () => ({ content: `# 合并\n- 甲一\n- 乙一\n${pad}` }) } as any, ['a.md', 'b.md'], 'a.md');
      await mergeInto(svc, { chat: async () => ({ content: `# 合并\n- 甲一\n- 乙一\n- 丙一\n${pad}` }) } as any, ['a.md', 'c.md'], 'a.md');
      // 先撤销最近一次（并入 c 的那次）
      const r2 = undoLastMerge(svc);
      expect(r2.undone).toBe(true);
      expect(r2.restored).toEqual(['c.md']);
      expect(svc.read('a.md')!.content).toContain('乙一');
      expect(svc.read('a.md')!.content).not.toContain('丙一');
      // 再撤销第一次（并入 b 的那次）：a.md 回到最初的样子
      const r1 = undoLastMerge(svc);
      expect(r1.undone).toBe(true);
      expect(r1.restored).toEqual(['b.md']);
      expect(svc.read('a.md')!.content).toContain('甲一');
      expect(svc.read('a.md')!.content).not.toContain('乙一');
    } finally {
      vi.useRealTimers();
    }
  });

  it('撤销之前先备份当前的目标文件（撤销本身可回滚）', async () => {
    const svc = new MemoryService(memDir);
    svc.write('a.md', '# 甲\n- 来自甲');
    svc.write('b.md', '# 乙\n- 来自乙');
    await mergeInto(svc, mergeLLM as any, ['a.md', 'b.md'], 'a.md');
    undoLastMerge(svc);
    const mergedBackup = historyFiles().filter((f) => f.endsWith('--a.md')).some((f) => readFileSync(join(memDir, '.history', f), 'utf-8').includes('合并'));
    expect(mergedBackup).toBe(true);
  });

  it('没有可撤销的整理 → undone=false，不动任何文件', () => {
    const svc = new MemoryService(memDir);
    svc.write('a.md', '# 甲\n- 内容');
    expect(undoLastMerge(svc)).toEqual({ undone: false });
    expect(svc.read('a.md')!.content).toContain('内容');
  });

  it('只能撤销一次：第二次已经没有可撤销的整理', async () => {
    const svc = new MemoryService(memDir);
    svc.write('a.md', '# 甲\n- 来自甲');
    svc.write('b.md', '# 乙\n- 来自乙');
    await mergeInto(svc, mergeLLM as any, ['a.md', 'b.md'], 'a.md');
    expect(undoLastMerge(svc).undone).toBe(true);
    expect(undoLastMerge(svc)).toEqual({ undone: false });
  });

  it('整理之后目标文件又被改过：撤销时这些改动留在备份里，不会丢', async () => {
    const svc = new MemoryService(memDir);
    svc.write('a.md', '# 甲\n- 来自甲');
    svc.write('b.md', '# 乙\n- 来自乙');
    await mergeInto(svc, mergeLLM as any, ['a.md', 'b.md'], 'a.md');
    appendToMemory(svc, 'a.md', '- 整理之后新增的一条', 'later.md');
    undoLastMerge(svc);
    expect(svc.read('a.md')!.content).not.toContain('整理之后新增的一条');
    const kept = historyFiles().filter((f) => f.endsWith('--a.md')).some((f) => readFileSync(join(memDir, '.history', f), 'utf-8').includes('整理之后新增的一条'));
    expect(kept).toBe(true);
  });

  it('被并入的文件名在整理之后又被新建 → 不覆盖它，如实报告', async () => {
    const svc = new MemoryService(memDir);
    svc.write('a.md', '# 甲\n- 来自甲');
    svc.write('b.md', '# 乙\n- 来自乙');
    await mergeInto(svc, mergeLLM as any, ['a.md', 'b.md'], 'a.md');
    svc.write('b.md', '# 新的乙\n- 后来新建的内容');
    const r = undoLastMerge(svc);
    expect(r.undone).toBe(true);
    expect(r.skipped).toEqual(['b.md']);
    expect(svc.read('b.md')!.content).toContain('后来新建的内容');
  });
});
