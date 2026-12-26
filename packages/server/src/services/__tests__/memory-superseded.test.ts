import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  MemoryService, factLines, rewriteCoverage, isLossyRewrite, distillMemory,
  supersededLines, keepSuperseded, stripSuperseded,
} from '../memory-service.js';
import { EvolutionService } from '../evolution-service.js';
import { auditMemory } from '../dream.js';
import { makeMemoryTools } from '../../tools/builtin/memory.js';
import { makeToolContext } from '../../tools/types.js';

/** 写盘后文件头上的信任标记（svc.write 带上 trust 时加的），比内容时先去掉 */
const withoutTrustHead = (t: string) => t.replace(/^<!--\s*trust:\s*\w+\s*-->\s*/, '');

/**
 * 记忆「已替代」标记（2026-12-25）：一条记忆被更新的说法取代后，旧的那条以前要么被整份改写掉（查不到来龙去脉），
 * 要么还留在文件里、检索时和新的说法一样被打分——模型分不清哪条是现状。
 * 现在：被取代的那一段上面加一行 `<!-- superseded: … -->`。
 *  · 检索：这一段照样搜得到，但排在没被取代的命中后面，并带 superseded 标记（只降权，不过滤）
 *  · 丢内容保护、对账、会话结束整理：这一段不当成"现状"（从它这里删掉不算丢内容；对账不再拿它去比）
 *  · 采纳记忆改写时，改写稿里整个消失的旧说法留在文件末尾、带上这行标记（查得到"以前怎么说、为什么改"）
 */

let dir: string;
let memDir: string;
let svc: MemoryService;
let evolution: EvolutionService;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'coral-superseded-'));
  memDir = join(dir, 'memory');
  mkdirSync(memDir, { recursive: true });
  svc = new MemoryService(memDir);
  evolution = new EvolutionService(
    { llm: { chat: async () => ({ content: '{}' }) } as any, skillsDir: join(dir, 'skills'), registry: { listAll: () => [], reloadSkill: async () => {} } as any, memoryDir: memDir },
    dir,
  );
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const MARK = '<!-- superseded: 端口已改为 3001，下面这条是旧说法 -->';
const TEXT = [
  '# 项目约定',
  '',
  '- 服务端口是 3001，本周验证过',
  MARK,
  '- 服务端口是 3000，去年验证过',
  '- 当时还开着调试开关',
  '',
  '- 文档统一放在 docs 目录下',
].join('\n');
const lines = (t: string) => t.split('\n');
const pick = (t: string, flags: boolean[]) => lines(t).filter((_, i) => flags[i]);

describe('哪几行算"已被取代"', () => {
  it('标记行 + 它后面同一段里的行（到空行为止）；别的段落不算', () => {
    const got = pick(TEXT, supersededLines(TEXT));
    expect(got).toEqual([MARK, '- 服务端口是 3000，去年验证过', '- 当时还开着调试开关']);
  });

  it('标记后面遇到标题就停；别处的注释（信任标记）不算这种标记', () => {
    const t = ['<!-- trust: reviewed -->', '', MARK, '- 旧说法', '## 另一节', '- 现行说法', '- 一条普通注释 <!-- note -->'].join('\n');
    expect(pick(t, supersededLines(t))).toEqual([MARK, '- 旧说法']);
  });
});

describe('检索：只降权，不过滤', () => {
  it('被取代的行照样搜得到，但排在没被取代的命中后面，并带 superseded 标记', () => {
    svc.write('project.md', TEXT);
    const r = svc.search('服务端口');
    expect(r.matches.map(m => m.text)).toHaveLength(2);
    expect(r.matches[0].text).toBe('- 服务端口是 3001，本周验证过');
    expect(r.matches[0]).not.toHaveProperty('superseded');
    expect(r.matches[1]).toMatchObject({ text: '- 服务端口是 3000，去年验证过', superseded: true });
    expect(r.matches[0].score!).toBeGreaterThan(r.matches[1].score!);
  });

  it('即使旧说法在文件尾部、吃到了"新近"加成，也排不过文件开头一条没有加成的现行说法', () => {
    const filler = Array.from({ length: 45 }, (_, i) => `- 无关的填充条目 ${i}`).join('\n');
    svc.write('long.md', ['# 笔记', '- 服务端口是 3001，现行', filler, MARK, '- 服务端口是 3000，旧说法'].join('\n'));

    const r = svc.search('服务端口');

    expect(r.matches.map(m => m.superseded ?? false)).toEqual([false, true]);
  });
});

describe('被取代的段不当成"现状"', () => {
  it('factLines 不收它 → 改写稿把它删了不算丢内容', () => {
    expect(factLines(TEXT)).not.toContain('- 服务端口是 3000，去年验证过');
    expect(factLines(TEXT)).toContain('- 服务端口是 3001，本周验证过');
    const withoutOld = stripSuperseded(TEXT);
    expect(withoutOld).not.toContain('3000');
    expect(isLossyRewrite(rewriteCoverage(TEXT, withoutOld))).toBe(false);
  });

  it('stripSuperseded：给对账 / 整理看的文本不带这一段；没有标记的文本原样', () => {
    expect(stripSuperseded('- a\n- b')).toBe('- a\n- b');
  });
});

describe('采纳记忆改写：消失的旧说法留下、带上标记', () => {
  const OLD_LINE = '- 服务端口是 3000，去年验证过';
  const NEW_LINE = '- 对外地址已迁到新域名，端口不再对外暴露';
  const ORIGINAL = ['# 项目约定', OLD_LINE, '- 代码审查每周五进行，由小林主持', '- 发布窗口是周二上午十点', '- 负责人是小林，副手是小王', '- 文档统一放在 docs 目录下'].join('\n');
  const REWRITTEN = ['# 项目约定', NEW_LINE, '- 代码审查每周五进行，由小林主持', '- 发布窗口是周二上午十点', '- 负责人是小林，副手是小王', '- 文档统一放在 docs 目录下'].join('\n');

  it('改写稿让一条旧说法整个消失（没到"丢内容"的程度）→ 采纳后它留在文件末尾、标"已被取代"；检索降权；回话里说明', async () => {
    expect(isLossyRewrite(rewriteCoverage(ORIGINAL, REWRITTEN))).toBe(false); // 前提：这份改写稿能过丢内容保护
    const [vanished] = [OLD_LINE];
    expect(rewriteCoverage(ORIGINAL, REWRITTEN).vanished).toBe(1); // 前提：确实有一条整个消失了
    expect(vanished).toBe(OLD_LINE);
    svc.write('project.md', ORIGINAL, { trust: 'unreviewed' });
    const p = evolution.proposeMemoryRewrite({ file: 'project.md', current: ORIGINAL, proposed: REWRITTEN, evidence: '轨迹', rationale: '矛盾' })!;

    const r = await evolution.decide(p.id, true);

    expect(r.ok).toBe(true);
    expect(r.message).toContain('被取代的 1 条旧说法');
    const after = svc.read('project.md')!.content;
    expect(after).toContain(NEW_LINE);
    expect(after).toContain('<!-- superseded:');
    expect(after).toContain(OLD_LINE);
    expect(withoutTrustHead(stripSuperseded(after)).trim()).toBe(REWRITTEN.trim()); // 现行内容就是用户批准的那份，一字不多
    expect(svc.read('project.md')!.trust).toBe('unreviewed'); // 信任标记不受影响
    const found = svc.search('服务端口').matches;
    expect(found.map(m => m.text)).toEqual([OLD_LINE]);
    expect(found[0].superseded).toBe(true);
  });

  it('只修正一两处、没有整条消失 → 不多加这一段（用户批准什么就写什么）', async () => {
    const fixed = ORIGINAL.replace('3000，去年验证过', '3001，本周验证过');
    svc.write('project.md', ORIGINAL, { trust: 'unreviewed' });
    const p = evolution.proposeMemoryRewrite({ file: 'project.md', current: ORIGINAL, proposed: fixed, evidence: '轨迹', rationale: '矛盾' })!;

    expect((await evolution.decide(p.id, true)).ok).toBe(true);

    expect(withoutTrustHead(svc.read('project.md')!.content).trim()).toBe(fixed);
    expect(svc.read('project.md')!.content).not.toContain('superseded');
  });

  it('以前留下的"已被取代"段，再改写一次还留着（不会被下一次改写冲掉）', async () => {
    const older = `${ORIGINAL}\n<!-- superseded: 更早的一次改写 -->\n- 更早的旧说法：端口是 8080`;
    svc.write('project.md', older, { trust: 'unreviewed' });
    const p = evolution.proposeMemoryRewrite({ file: 'project.md', current: older, proposed: REWRITTEN, evidence: '轨迹', rationale: '矛盾' })!;

    expect((await evolution.decide(p.id, true)).ok).toBe(true);

    const content = svc.read('project.md')!.content;
    expect(content).toContain('- 更早的旧说法：端口是 8080');
    expect(content).toContain(OLD_LINE);
    expect(withoutTrustHead(stripSuperseded(content)).trim()).toBe(REWRITTEN.trim());
  });
});

describe('keepSuperseded（纯函数）', () => {
  it('没有消失的行 → 原样返回', () => {
    const t = '# a\n- b\n- c';
    expect(keepSuperseded(t, t, '说明')).toBe(t);
  });
});

describe('对账不再拿"已被取代"的段去比', () => {
  it('对账提示词里的记忆条目不带这一段', async () => {
    const prompts: string[] = [];
    const evo = new EvolutionService(
      { llm: { chat: async (req: any) => { prompts.push(req.messages[0].content); return { content: JSON.stringify({ verdict: 'consistent' }) }; } }, skillsDir: join(dir, 'skills'), registry: { listAll: () => [], reloadSkill: async () => {} } as any, memoryDir: memDir },
      dir,
    );
    svc.write('project.md', TEXT);
    const search = { search: () => [] } as any;

    const r = await auditMemory({ svc, evolution: evo, llm: (evo as any).deps.llm, search });

    expect(r.audited).toBe(1); // 前提：这个文件确实被对账了
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('- 服务端口是 3001，本周验证过');
    expect(prompts[0]).not.toContain('3000');
    expect(svc.read('project.md')!.content).toBe(TEXT); // 对账只读不写
  });
});

describe('会话结束整理：给模型看的既有记忆只带现行说法', () => {
  it('既有记忆库上下文里没有"已被取代"的段', async () => {
    svc.write('project.md', TEXT);
    const captured: string[] = [];

    await distillMemory(
      { async complete(messages: any) { captured.push(messages.map((m: any) => m.content).join('\n')); return { content: JSON.stringify({ long_term: [], session_files: [], session_points: [] }) }; } } as any,
      svc, 'transcript',
    );

    const all = captured.join('\n');
    expect(all).toContain('- 服务端口是 3001，本周验证过'); // 前提：这个文件确实给模型看了
    expect(all).not.toContain('3000');
  });
});

describe('模型看到的检索结果（memory_search 工具）', () => {
  it('被取代的命中带 superseded 字段，文字后面也点明"不是现状"；现行说法不带', async () => {
    svc.write('project.md', TEXT);
    const [, , , search] = makeMemoryTools(svc);

    const r = await search.invoke({ query: '服务端口' }, makeToolContext());

    expect(r.ok).toBe(true);
    const matches = (r.data as any).matches;
    expect(matches).toHaveLength(2); // 前提：新旧说法都搜到了
    expect(matches[0].text).toBe('- 服务端口是 3001，本周验证过');
    expect(matches[0]).not.toHaveProperty('superseded');
    expect(matches[1]).toMatchObject({ superseded: true });
    expect(matches[1].text).toBe('- 服务端口是 3000，去年验证过（已被取代的旧说法，仅作历史参考，不是现状）');
  });
});
