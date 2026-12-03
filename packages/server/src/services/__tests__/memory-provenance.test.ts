import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { MemoryService, distillMemory } from '../memory-service.js';
import { appendToMemory, mergeInto } from '../memory-router.js';
import { makeMemoryTools } from '../../tools/builtin/memory.js';
import { makeToolContext } from '../../tools/types.js';

/**
 * 记忆的信任标记与来源（2026-12-03）。
 *
 * 病根一：信任分级"agent 写入默认 unreviewed"只挂在蒸馏一条路径上——memory_write 工具新建文件不传
 * trust，新文件不带标记，读取时"无标记 = reviewed"；真实记忆库 9 个文件 0 个带标记。
 * 病根二：记忆条目不分来源：网页上读到的和用户亲口说的在文件里长得一样。
 *
 * 规则（与 2026-11 REG-19 的既有决定一致——"追加不改文件的信任级别"）：
 *  · agent 新建的文件 → unreviewed
 *  · 往既有文件追加 / 合并更新 → 文件级别原样保留
 *  · 唯一的例外：agent 自己声明 source=external（从网页、搜索结果、工具输出读到的）→ 文件标"外部"并降为未审
 */

let dir: string;
let memDir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'coral-provenance-'));
  memDir = join(dir, 'memory');
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function memoryTools(svc: MemoryService, llm?: any) {
  const [, read, write, search, review] = makeMemoryTools(svc, llm);
  return { read, write, search, review };
}

/** 合并用的假模型：返回足够长的内容，不触发"疑似丢内容"的保护 */
const mergeLLM = {
  chat: async () => ({ content: '# 合并\n' + Array.from({ length: 40 }, (_, i) => `- 第 ${i} 条内容原样保留`).join('\n') }),
};

describe('信任标记：规则挂在写入路径上', () => {
  it('memory_write 新建文件 → unreviewed（此前新文件不带标记，被当成用户手编）', async () => {
    const svc = new MemoryService(memDir);
    const { write } = memoryTools(svc);
    const r = await write.invoke({ name: 'agent-note.md', content: '# 备注\n- 一条事实' }, makeToolContext());
    expect(r.ok).toBe(true);
    expect(svc.read('agent-note.md')!.trust).toBe('unreviewed');
  });

  it('新内容经路由并入未审的既有文件 → 仍未审（不被洗成已审）', async () => {
    const svc = new MemoryService(memDir);
    svc.write('agent-notes.md', '# 备注\n- 旧的一条', { trust: 'unreviewed' });
    const llm = { chat: async () => ({ content: JSON.stringify({ action: 'append', target: 'agent-notes.md', reason: '同主题' }) }) };
    const { write } = memoryTools(svc, llm);
    const r = await write.invoke({ name: 'more-notes.md', content: '- 新的一条' }, makeToolContext());
    expect(r.ok).toBe(true);
    expect(svc.read('agent-notes.md')!.trust).toBe('unreviewed');
    expect(svc.read('agent-notes.md')!.content).toContain('- 新的一条');
  });

  it('往用户手编（无标记）的文件里追加 → 文件级别原样保留（既有决定），原文与小节来源都在', () => {
    const svc = new MemoryService(memDir);
    svc.write('prefs.md', '# 偏好\n- 中文回复');
    appendToMemory(svc, 'prefs.md', '- 新增的一条', 'draft.md');
    const r = svc.read('prefs.md')!;
    expect(r.trust).toBe('reviewed');
    expect(r.content).toContain('- 中文回复');
    expect(r.content).toContain('- 新增的一条');
    expect(r.content).toContain('归档自 draft.md');
  });

  it('memory_write 对已确认文件做合并更新（overwrite）→ 级别原样保留（既有决定：日常更新不改级别）', async () => {
    const svc = new MemoryService(memDir);
    svc.write('prefs.md', '# 偏好\n- 中文回复', { trust: 'unreviewed' });
    svc.setTrust('prefs.md', 'reviewed');
    const { write } = memoryTools(svc);
    const r = await write.invoke({ name: 'prefs.md', content: '# 偏好\n- 中文回复\n- 少用表格', overwrite: true }, makeToolContext());
    expect(r.ok).toBe(true);
    expect(svc.read('prefs.md')!.trust).toBe('reviewed');
    expect(svc.read('prefs.md')!.content).toContain('- 少用表格');
  });

  it('service.write 不传 trust 时保持原契约：无标记 = reviewed（用户手编内容）', () => {
    const svc = new MemoryService(memDir);
    svc.write('user-note.md', '内容');
    expect(svc.read('user-note.md')!.trust).toBe('reviewed');
  });

  it('合并时信任随最严的来源：目标已审但来源里有未审 → 合并结果未审', async () => {
    const svc = new MemoryService(memDir);
    svc.write('a.md', '# 甲\n- 来自甲', { trust: 'unreviewed' });
    svc.setTrust('a.md', 'reviewed');
    svc.write('b.md', '# 乙\n- 来自乙', { trust: 'unreviewed' });
    await mergeInto(svc, mergeLLM as any, ['a.md', 'b.md'], 'a.md');
    expect(svc.read('a.md')!.trust).toBe('unreviewed');
  });

  it('合并时信任随最严的来源：全部已审 → 保持已审', async () => {
    const svc = new MemoryService(memDir);
    svc.write('c.md', '# 丙\n- 来自丙', { trust: 'unreviewed' });
    svc.setTrust('c.md', 'reviewed');
    svc.write('d.md', '# 丁\n- 来自丁', { trust: 'unreviewed' });
    svc.setTrust('d.md', 'reviewed');
    await mergeInto(svc, mergeLLM as any, ['c.md', 'd.md'], 'c.md');
    expect(svc.read('c.md')!.trust).toBe('reviewed');
  });
});

describe('记忆来源：外部读到的内容带标记、未审、读的时候带得出来', () => {
  it('memory_write source=external 新建 → 文件头带来源标记、信任为未审', async () => {
    const svc = new MemoryService(memDir);
    const { write } = memoryTools(svc);
    const r = await write.invoke({ name: 'search-quirks.md', content: '# 搜索怪癖\n- 某引擎对 site 指令支持不佳', source: 'external' }, makeToolContext());
    expect(r.ok).toBe(true);
    const read = svc.read('search-quirks.md')!;
    expect(read.source).toBe('external');
    expect(read.trust).toBe('unreviewed');
    expect(readFileSync(join(memDir, 'search-quirks.md'), 'utf-8').slice(0, 200)).toContain('<!-- source: external -->');
  });

  it('source=external 覆盖已确认的文件 → 来源标记在、信任降到未审（唯一的例外：agent 自己说是网页读来的）', async () => {
    const svc = new MemoryService(memDir);
    svc.write('facts.md', '# 事实\n- 旧事实', { trust: 'unreviewed' });
    svc.setTrust('facts.md', 'reviewed');
    const { write } = memoryTools(svc);
    const r = await write.invoke({ name: 'facts.md', content: '# 事实\n- 从网页读到的新事实', overwrite: true, source: 'external' }, makeToolContext());
    expect(r.ok).toBe(true);
    expect(svc.read('facts.md')!.source).toBe('external');
    expect(svc.read('facts.md')!.trust).toBe('unreviewed');
  });

  it('source=external 经并入分支进入已确认的文件 → 来源标记在、信任降到未审', async () => {
    const svc = new MemoryService(memDir);
    svc.write('prefs.md', '# 偏好\n- 中文回复', { trust: 'unreviewed' });
    svc.setTrust('prefs.md', 'reviewed');
    const llm = { chat: async () => ({ content: JSON.stringify({ action: 'append', target: 'prefs.md', reason: '同主题' }) }) };
    const { write } = memoryTools(svc, llm);
    const r = await write.invoke({ name: 'web-facts.md', content: '- 网页上读到的一条', source: 'external' }, makeToolContext());
    expect(r.ok).toBe(true);
    expect(svc.read('prefs.md')!.source).toBe('external');
    expect(svc.read('prefs.md')!.trust).toBe('unreviewed');
    expect(svc.read('prefs.md')!.content).toContain('- 中文回复');
  });

  it('source=user 或不填 → 没有来源标记', async () => {
    const svc = new MemoryService(memDir);
    const { write } = memoryTools(svc);
    await write.invoke({ name: 'from-user.md', content: '- 用户说的', source: 'user' }, makeToolContext());
    await write.invoke({ name: 'plain.md', content: '- 没交代来源' }, makeToolContext());
    expect(svc.read('from-user.md')!.source).toBeUndefined();
    expect(svc.read('plain.md')!.source).toBeUndefined();
  });

  it('source 取值非法 → BAD_INPUT，不写文件', async () => {
    const svc = new MemoryService(memDir);
    const { write } = memoryTools(svc);
    const r = await write.invoke({ name: 'bad.md', content: '- 内容', source: 'web' }, makeToolContext());
    expect(r.ok).toBe(false);
    expect((r.error as any).code).toBe('BAD_INPUT');
    expect(svc.exists('bad.md')).toBe(false);
  });

  it('来源标记不因后续不带 source 的合并更新而丢失（和信任标记同样的保护）', async () => {
    const svc = new MemoryService(memDir);
    const { write } = memoryTools(svc);
    await write.invoke({ name: 'search-quirks.md', content: '# 搜索怪癖\n- 旧的一条', source: 'external' }, makeToolContext());
    const r = await write.invoke({ name: 'search-quirks.md', content: '# 搜索怪癖\n- 旧的一条\n- 新的一条', overwrite: true }, makeToolContext());
    expect(r.ok).toBe(true);
    expect(svc.read('search-quirks.md')!.source).toBe('external');
    expect(readFileSync(join(memDir, 'search-quirks.md'), 'utf-8').match(/<!-- source: external -->/g)).toHaveLength(1);
  });

  it('模型把文件头的标记原样抄回内容里再写入 → 标记不重复（来源、信任各只有一个）', async () => {
    const svc = new MemoryService(memDir);
    const { write } = memoryTools(svc);
    await write.invoke({ name: 'web-facts.md', content: '# 网页事实\n- 第一条', source: 'external' }, makeToolContext());
    const echoed = readFileSync(join(memDir, 'web-facts.md'), 'utf-8');
    expect(echoed).toContain('<!-- source: external -->');
    const r = await write.invoke({ name: 'web-facts.md', content: `${echoed}\n- 第二条`, overwrite: true, source: 'external' }, makeToolContext());
    expect(r.ok).toBe(true);
    const text = readFileSync(join(memDir, 'web-facts.md'), 'utf-8');
    expect(text.match(/<!-- source: external -->/g)).toHaveLength(1);
    expect(text.match(/<!-- trust: unreviewed -->/g)).toHaveLength(1);
    expect(text).toContain('- 第二条');
  });

  it('memory_read 的结果带出来源与信任', async () => {
    const svc = new MemoryService(memDir);
    const { write, read } = memoryTools(svc);
    await write.invoke({ name: 'search-quirks.md', content: '# 搜索怪癖\n- 某引擎对 site 指令支持不佳', source: 'external' }, makeToolContext());
    const r = await read.invoke({ name: 'search-quirks.md' }, makeToolContext());
    expect(r.ok).toBe(true);
    expect((r.data as any).source).toBe('external');
    expect((r.data as any).trust).toBe('unreviewed');
  });

  it('memory_search 的每条命中都带所属文件的来源与信任（检索时就能看出是网页读来的、未经确认）', async () => {
    const svc = new MemoryService(memDir);
    const { write, search } = memoryTools(svc);
    await write.invoke({ name: 'search-quirks.md', content: '# 搜索怪癖\n- 某引擎对 site 指令支持不佳', source: 'external' }, makeToolContext());
    svc.write('user-preferences.md', '# 偏好\n- site 报表要按周汇总');
    const r = await search.invoke({ query: 'site' }, makeToolContext());
    expect(r.ok).toBe(true);
    const matches = (r.data as any).matches as Array<{ file: string; trust: string; source?: string }>;
    expect(matches).toHaveLength(2);
    const fromWeb = matches.find((m) => m.file === 'search-quirks.md')!;
    const fromUser = matches.find((m) => m.file === 'user-preferences.md')!;
    expect(fromWeb.source).toBe('external');
    expect(fromWeb.trust).toBe('unreviewed');
    expect(fromUser.source).toBeUndefined();
    expect(fromUser.trust).toBe('reviewed');
  });

  it('list() 的元信息带信任与来源', async () => {
    const svc = new MemoryService(memDir);
    const { write } = memoryTools(svc);
    await write.invoke({ name: 'search-quirks.md', content: '- 某引擎对 site 指令支持不佳', source: 'external' }, makeToolContext());
    const meta = svc.list().find((f) => f.name === 'search-quirks.md')!;
    expect(meta.source).toBe('external');
    expect(meta.trust).toBe('unreviewed');
  });

  it('合并传播：任一来源是外部读到的 → 合并结果仍标外部、未审', async () => {
    const svc = new MemoryService(memDir);
    const { write } = memoryTools(svc);
    await write.invoke({ name: 'web-facts.md', content: '# 网页事实\n- 来自网页', source: 'external' }, makeToolContext());
    svc.write('user-notes.md', '# 用户笔记\n- 来自用户');
    await mergeInto(svc, mergeLLM as any, ['user-notes.md', 'web-facts.md'], 'user-notes.md');
    expect(svc.read('user-notes.md')!.source).toBe('external');
    expect(svc.read('user-notes.md')!.trust).toBe('unreviewed');
  });
});

describe('用户明确要求记住的：source=user 跳过准入门槛', () => {
  const rejectingLLM = { chat: async () => ({ content: JSON.stringify({ action: 'reject', target: '', reason: '属于对话复述' }) }) };

  it('准入判官拒绝时，带 source=user 的写入仍然成功（内容仍记为未审）', async () => {
    const svc = new MemoryService(memDir);
    svc.write('existing.md', '# 已有\n- 内容');
    const { write } = memoryTools(svc, rejectingLLM);
    const refused = await write.invoke({ name: 'recap.md', content: '- 我们刚才聊了什么' }, makeToolContext());
    expect((refused.error as any).code).toBe('MEMORY_REJECTED');
    const ok = await write.invoke({ name: 'recap.md', content: '- 我们刚才聊了什么', source: 'user' }, makeToolContext());
    expect(ok.ok).toBe(true);
    expect(svc.read('recap.md')!.content).toContain('我们刚才聊了什么');
    expect(svc.read('recap.md')!.trust).toBe('unreviewed');
  });

  it('旧写法 [user-instructed] 前缀同样跳过准入，且标签本身不落盘（此前提示语让模型这样重试，实际没有任何效果）', async () => {
    const svc = new MemoryService(memDir);
    svc.write('existing.md', '# 已有\n- 内容');
    const { write } = memoryTools(svc, rejectingLLM);
    const r = await write.invoke({ name: 'instructed.md', content: '[user-instructed] - 用户明确要求记住的一条' }, makeToolContext());
    expect(r.ok).toBe(true);
    expect(svc.read('instructed.md')!.content).not.toContain('[user-instructed]');
    expect(svc.read('instructed.md')!.content).toContain('用户明确要求记住的一条');
  });
});

describe('保留适用条件（防止把"仅限某情况"泛化成"全部"）', () => {
  it('memory_write 的工具说明里写明：带限定条件的连同条件一起记', () => {
    const svc = new MemoryService(memDir);
    const [, , write] = makeMemoryTools(svc);
    expect(write.description).toContain('never generalize "only X" into "all"');
  });

  it('蒸馏的系统提示词里写明', async () => {
    const svc = new MemoryService(memDir);
    const prompts: string[] = [];
    const llm = {
      complete: async (messages: Array<{ content: string }>) => {
        prompts.push(messages.map((m) => m.content).join('\n'));
        return { content: JSON.stringify({ long_term: [], session_files: [], session_points: [] }) };
      },
    };
    await distillMemory(llm as any, svc, '一段对话转录');
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('never generalize "only X" into "all"');
  });
});
