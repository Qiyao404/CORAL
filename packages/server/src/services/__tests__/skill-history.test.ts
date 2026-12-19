import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync, utimesSync, readdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { listHistory, rollback } from '../../services/skill-history-service.js';
import { writeSkillAtomic } from '../../skill-runtime/skill-writer.js';

/** 技能版本历史与回滚（演化提议的安全网） */

let skillsDir: string;
beforeEach(() => {
  skillsDir = mkdtempSync(join(tmpdir(), 'coral-skillhist-'));
  mkdirSync(join(skillsDir, 'demo-skill', '.history'), { recursive: true });
});
afterEach(() => rmSync(skillsDir, { recursive: true, force: true }));

describe('listHistory', () => {
  it('按时间倒序列出版本，diff 与当前内容对照（- 旧 + 新）', () => {
    writeFileSync(join(skillsDir, 'demo-skill', 'SKILL.md'), '---\nname: demo-skill\n---\n\nv2 内容', 'utf-8');
    writeFileSync(join(skillsDir, 'demo-skill', '.history', 'a.md'), '---\nname: demo-skill\n---\n\nv1 内容', 'utf-8');
    const { versions, current } = listHistory(skillsDir, 'demo-skill');
    expect(current).toContain('v2 内容');
    expect(versions.length).toBe(1);
    expect(versions[0].diff).toContain('-v1 内容');
    expect(versions[0].diff).toContain('+v2 内容');
  });

  it('无历史时返回空列表不报错', () => {
    writeFileSync(join(skillsDir, 'demo-skill', 'SKILL.md'), 'x', 'utf-8');
    rmSync(join(skillsDir, 'demo-skill', '.history'), { recursive: true });
    const { versions } = listHistory(skillsDir, 'demo-skill');
    expect(versions).toHaveLength(0);
  });
});

describe('rollback', () => {
  it('恢复指定版本；当前版本自动备份（回滚可回滚）；路径穿越被拒', () => {
    writeFileSync(join(skillsDir, 'demo-skill', 'SKILL.md'), '当前=v2', 'utf-8');
    writeFileSync(join(skillsDir, 'demo-skill', '.history', 'v1.md'), '旧=v1', 'utf-8');

    const r = rollback(skillsDir, 'demo-skill', 'v1.md');
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.backedUpAs).toMatch(/^pre-rollback-/);
    expect(readFileSync(join(skillsDir, 'demo-skill', 'SKILL.md'), 'utf-8')).toBe('旧=v1');
    // 当前版（v2）已入历史 → 再次回滚可恢复
    const again = rollback(skillsDir, 'demo-skill', r.ok ? r.backedUpAs : '');
    expect(again.ok).toBe(true);
    expect(readFileSync(join(skillsDir, 'demo-skill', 'SKILL.md'), 'utf-8')).toBe('当前=v2');

    // 路径穿越/不存在：拒绝
    const bad = rollback(skillsDir, 'demo-skill', '../outside.md');
    expect(bad.ok).toBe(false);
    expect(existsSync(join(skillsDir, 'outside.md'))).toBe(false);
  });
});

describe('回滚：效果声明不许被旧版本带掉', () => {
  // 回滚是用一份旧清单整份替换当前清单——旧版本里没有的声明，回滚后就没了。
  // 这些声明决定模型代码要不要人工审批、外部内容带不带来源标记（见 skill-effects.ts），和编辑 / 导入是同一条规矩
  const fm = (version: string, extra: string, body: string) =>
    `---\nname: demo-skill\nversion: "${version}"\ndescription: "测试技能"\nexecution_mode: llm_only\n${extra}---\n\n${body}\n`;
  const WITH = fm('2.0.0', 'brings_external_content: true\n', 'v2 内容');
  const WITHOUT = fm('1.0.0', '', 'v1 内容');
  const current = () => join(skillsDir, 'demo-skill', 'SKILL.md');
  const historyNames = () => readdirSync(join(skillsDir, 'demo-skill', '.history')).sort();

  it('当前版本带着声明、要恢复的旧版本没有 → 拒绝：当前文件没动、没有产生备份，错误里点名', () => {
    writeFileSync(current(), WITH, 'utf-8');
    writeFileSync(join(skillsDir, 'demo-skill', '.history', 'old.md'), WITHOUT, 'utf-8');

    const r = rollback(skillsDir, 'demo-skill', 'old.md');

    expect(r.ok).toBe(false);
    if (!r.ok) { expect(r.error).toContain('brings_external_content'); expect(r.dropped).toEqual(['brings_external_content']); }
    expect(readFileSync(current(), 'utf-8')).toBe(WITH);
    expect(historyNames()).toEqual(['old.md']);
  });

  it('明确允许（allowEffectDrop: true）→ 照常回滚，当前版本先备份', () => {
    writeFileSync(current(), WITH, 'utf-8');
    writeFileSync(join(skillsDir, 'demo-skill', '.history', 'old.md'), WITHOUT, 'utf-8');

    expect(rollback(skillsDir, 'demo-skill', 'old.md', { allowEffectDrop: true }).ok).toBe(true);

    expect(readFileSync(current(), 'utf-8')).toBe(WITHOUT);
    expect(historyNames().some(n => n.startsWith('pre-rollback-'))).toBe(true);
  });

  it('旧版本也带着声明、或当前版本本来就没有声明 → 不受影响', () => {
    writeFileSync(current(), WITHOUT, 'utf-8');
    writeFileSync(join(skillsDir, 'demo-skill', '.history', 'newer.md'), WITH, 'utf-8');
    writeFileSync(join(skillsDir, 'demo-skill', '.history', 'older.md'), fm('0.9.0', '', 'v0.9 内容'), 'utf-8');

    expect(rollback(skillsDir, 'demo-skill', 'newer.md').ok).toBe(true);
    expect(readFileSync(current(), 'utf-8')).toBe(WITH);

    writeFileSync(current(), WITHOUT, 'utf-8');   // 换一个场景：当前版本本来就没有声明
    expect(rollback(skillsDir, 'demo-skill', 'older.md').ok).toBe(true);
    expect(readFileSync(current(), 'utf-8')).toContain('v0.9 内容');
  });
});

/** 手动编辑保存的集中式备份（skills/.history/<name>/<时间戳>/SKILL.md）与演化备份的合并视图 */
describe('listHistory + 手动编辑备份', () => {
  const payloadOf = (prompt: string) => ({
    frontmatter: { name: 'demo-skill', version: '1.0.0', description: '测试技能', execution_mode: 'prompt' },
    promptContent: prompt,
  });

  it('手动保存（keepHistory 默认 / 显式 true）后，listHistory 列出保存前版本且 origin=edit', () => {
    writeSkillAtomic(skillsDir, 'demo-skill', payloadOf('第一版提示词'), { overwrite: true });
    // 覆盖保存（keepHistory 默认开启）→ 旧版进集中式备份
    writeSkillAtomic(skillsDir, 'demo-skill', payloadOf('第二版提示词'), { overwrite: true });
    // 再显式 keepHistory: true 覆盖一次
    writeSkillAtomic(skillsDir, 'demo-skill', payloadOf('第三版提示词'), { overwrite: true, keepHistory: true });

    // 固定两份备份的 mtime，避免保存过快导致文件系统时间精度影响排序断言
    // （首次 overwrite 时目标还没有 SKILL.md，writeSkillAtomic 会留下一个空的时间戳目录，无 SKILL.md → 不算版本）
    const centralDir = join(skillsDir, '.history', 'demo-skill');
    const tsDirs = readdirSync(centralDir).filter(ts => existsSync(join(centralDir, ts, 'SKILL.md')));
    expect(tsDirs).toHaveLength(2);
    for (const ts of tsDirs) {
      const p = join(centralDir, ts, 'SKILL.md');
      const ms = readFileSync(p, 'utf-8').includes('第一版提示词') ? 1000 : 2000;
      utimesSync(p, new Date(ms), new Date(ms));
    }

    const { versions, current } = listHistory(skillsDir, 'demo-skill');
    expect(current).toContain('第三版提示词');
    expect(versions.length).toBe(2);
    for (const v of versions) {
      expect(v.origin).toBe('edit');
      expect(v.file).toMatch(/^edit\/[0-9TZ-]+$/);
      expect(typeof v.mtime).toBe('string');
      expect(Number.isNaN(new Date(v.mtime).getTime())).toBe(false);
      expect(typeof v.diff).toBe('string');
    }
    // 从新到旧：新的是上一版（第二版），旧的是第一版；不包含当前版内容
    expect(versions[0].content).toContain('第二版提示词');
    expect(versions[0].content).not.toContain('第三版提示词');
    expect(versions[0].diff).toContain('-第二版提示词');
    expect(versions[0].diff).toContain('+第三版提示词');
    expect(versions[1].content).toContain('第一版提示词');
    expect(versions[1].content).not.toContain('第二版提示词');
  });

  it('同一毫秒内连续保存：每一版都在，后一次备份不会覆盖前一次；首次保存不留空目录（CI 的快机器上真实发生过）', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-12-03T07:45:31.910Z'));
      writeSkillAtomic(skillsDir, 'demo-skill', payloadOf('第一版提示词'), { overwrite: true });
      writeSkillAtomic(skillsDir, 'demo-skill', payloadOf('第二版提示词'), { overwrite: true });
      writeSkillAtomic(skillsDir, 'demo-skill', payloadOf('第三版提示词'), { overwrite: true });
      const { versions, current } = listHistory(skillsDir, 'demo-skill');
      expect(current).toContain('第三版提示词');
      expect(versions).toHaveLength(2);
      const all = versions.map(v => v.content).join('\n');
      expect(all).toContain('第一版提示词');
      expect(all).toContain('第二版提示词');
      for (const v of versions) expect(v.file).toMatch(/^edit\/[0-9TZ-]+$/);
      // 没有"只有目录没有文件"的空备份
      const centralDir = join(skillsDir, '.history', 'demo-skill');
      for (const ts of readdirSync(centralDir)) expect(existsSync(join(centralDir, ts, 'SKILL.md'))).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('演化式备份仍列出且 origin=evolution', () => {
    writeFileSync(join(skillsDir, 'demo-skill', 'SKILL.md'), '---\nname: demo-skill\n---\n\n采纳后内容B', 'utf-8');
    writeFileSync(join(skillsDir, 'demo-skill', '.history', 'pre-accept-x.md'), '---\nname: demo-skill\n---\n\n采纳前内容A', 'utf-8');
    const { versions } = listHistory(skillsDir, 'demo-skill');
    expect(versions.length).toBe(1);
    expect(versions[0].file).toBe('pre-accept-x.md');
    expect(versions[0].origin).toBe('evolution');
    expect(versions[0].content).toContain('采纳前内容A');
    expect(versions[0].content).not.toContain('采纳后内容B');
    expect(versions[0].diff).toContain('-采纳前内容A');
    expect(versions[0].diff).toContain('+采纳后内容B');
  });

  it('两处都有时按修改时间从新到旧混排', () => {
    writeFileSync(join(skillsDir, 'demo-skill', 'SKILL.md'), '当前版本C', 'utf-8');
    const central = join(skillsDir, '.history', 'demo-skill');
    mkdirSync(join(central, '2026-01-01T00-00-01-000Z'), { recursive: true });
    writeFileSync(join(central, '2026-01-01T00-00-01-000Z', 'SKILL.md'), '编辑备份一', 'utf-8');
    mkdirSync(join(central, '2026-01-01T00-00-03-000Z'), { recursive: true });
    writeFileSync(join(central, '2026-01-01T00-00-03-000Z', 'SKILL.md'), '编辑备份三', 'utf-8');
    writeFileSync(join(skillsDir, 'demo-skill', '.history', 'pre-accept.md'), '演化备份二', 'utf-8');
    // 固定 mtime，避免文件系统时间精度影响排序断言
    utimesSync(join(central, '2026-01-01T00-00-01-000Z', 'SKILL.md'), new Date(1000), new Date(1000));
    utimesSync(join(skillsDir, 'demo-skill', '.history', 'pre-accept.md'), new Date(2000), new Date(2000));
    utimesSync(join(central, '2026-01-01T00-00-03-000Z', 'SKILL.md'), new Date(3000), new Date(3000));

    const { versions } = listHistory(skillsDir, 'demo-skill');
    expect(versions.map(v => [v.file, v.origin])).toEqual([
      ['edit/2026-01-01T00-00-03-000Z', 'edit'],
      ['pre-accept.md', 'evolution'],
      ['edit/2026-01-01T00-00-01-000Z', 'edit'],
    ]);
    expect(versions[0].content).toBe('编辑备份三');
    expect(versions[1].content).toBe('演化备份二');
    expect(versions[2].content).toBe('编辑备份一');
  });
});

describe('rollback 集中式手动编辑备份', () => {
  const TS = '2026-03-04T05-06-07-000Z';

  function seedEditBackup() {
    writeFileSync(join(skillsDir, 'demo-skill', 'SKILL.md'), '手动编辑后的当前版', 'utf-8');
    mkdirSync(join(skillsDir, '.history', 'demo-skill', TS), { recursive: true });
    writeFileSync(join(skillsDir, '.history', 'demo-skill', TS, 'SKILL.md'), '手动编辑前的旧版', 'utf-8');
  }

  it('恢复 edit/<时间戳> 版本；当前版本先备份进技能目录 .history/（回滚可回滚）', () => {
    seedEditBackup();

    const r = rollback(skillsDir, 'demo-skill', `edit/${TS}`);
    expect(r.ok).toBe(true);
    const backedUpAs = r.ok ? r.backedUpAs : '';
    expect(r.ok && r.restoredFrom).toBe(`edit/${TS}`);
    expect(backedUpAs).toMatch(/^pre-rollback-.*\.md$/);
    // 当前版已备份进技能目录 .history/，内容是回滚前的版本
    expect(readFileSync(join(skillsDir, 'demo-skill', '.history', backedUpAs), 'utf-8')).toBe('手动编辑后的当前版');
    // SKILL.md 已恢复为备份内容
    expect(readFileSync(join(skillsDir, 'demo-skill', 'SKILL.md'), 'utf-8')).toBe('手动编辑前的旧版');
    // 回滚产生的备份在列表里可见且 origin=evolution（回滚可回滚）
    const { versions } = listHistory(skillsDir, 'demo-skill');
    const entry = versions.find(v => v.file === backedUpAs);
    expect(entry?.origin).toBe('evolution');
    expect(entry?.content).toBe('手动编辑后的当前版');
  });

  it('非法 file 取值被拒绝：路径穿越、非 edit/<时间戳> 形状，且不产生任何备份', () => {
    seedEditBackup();
    mkdirSync(join(skillsDir, 'outside'), { recursive: true });
    writeFileSync(join(skillsDir, 'outside', 'SKILL.md'), '越界文件不动', 'utf-8');

    const badFiles = [
      'edit/../../outside/SKILL.md',
      'edit/2026-03-04T05-06-07-000Z/../../outside/SKILL.md',
      `edit/${TS}/extra`,
      'edit/2026-03-04T05-06-07-000Z/x.md',
      'edit/abc$bad',
      'edit/',
      'edit',
      'foo/bar.md',
      '../outside.md',
    ];
    for (const f of badFiles) {
      const r = rollback(skillsDir, 'demo-skill', f);
      expect(r.ok, `file=${f} 应被拒绝`).toBe(false);
    }
    // 当前版本未被改动，越界文件未被读取
    expect(readFileSync(join(skillsDir, 'demo-skill', 'SKILL.md'), 'utf-8')).toBe('手动编辑后的当前版');
    expect(readFileSync(join(skillsDir, 'outside', 'SKILL.md'), 'utf-8')).toBe('越界文件不动');
    // 被拒的请求不产生回滚备份
    const histFiles = readdirSync(join(skillsDir, 'demo-skill', '.history'));
    expect(histFiles.filter(f => f.startsWith('pre-rollback-'))).toHaveLength(0);
    // 合法形状不误伤
    const good = rollback(skillsDir, 'demo-skill', `edit/${TS}`);
    expect(good.ok).toBe(true);
  });

  it('校验放宽时会被抓住：穿越目标处放了诱饵文件，校验一旦放行就会真的恢复它（变异验证补强）', () => {
    seedEditBackup();
    // 诱饵：edit/../.. 解析后正好是 <skillsDir>/SKILL.md —— 校验只认"edit/时间戳"的形状，不该走到这里
    writeFileSync(join(skillsDir, 'SKILL.md'), '诱饵内容', 'utf-8');
    const r = rollback(skillsDir, 'demo-skill', 'edit/../..');
    expect(r.ok).toBe(false);
    expect(readFileSync(join(skillsDir, 'demo-skill', 'SKILL.md'), 'utf-8')).toBe('手动编辑后的当前版');
    expect(readdirSync(join(skillsDir, 'demo-skill', '.history')).filter(f => f.startsWith('pre-rollback-'))).toHaveLength(0);
  });
});
