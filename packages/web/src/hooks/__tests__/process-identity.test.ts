import { describe, it, expect } from 'vitest';
import { deriveIdentity, buildText, processText, type Identity, type Translate } from '../process-identity';

/**
 * 设置页的进程身份（2026-12-25）：健康接口多出的 pid / startedAt / build 怎么变成两行人话。
 * 文案规矩：拿不到的事实说"未知"，不默认说"干净"；老版本的服务没有这些字段 → 整块不显示。
 */

const t: Translate = (key: string, vars?: Record<string, unknown>) =>
  vars ? `${key}(${Object.values(vars).join(',')})` : key;

const FULL: Identity = { commit: '7f0d10a2bb7532f936f1278310d01946856a568b', dirty: true, builtAt: '2026-12-25T10:00:00.000Z', pid: 18248, startedAt: '2026-12-25T10:00:30.000Z' };

describe('deriveIdentity：从健康接口的返回里取身份', () => {
  it('字段齐 → 原样；提交号去首尾空白、只认像提交号的', () => {
    expect(deriveIdentity({ pid: 18248, startedAt: '2026-12-25T10:00:30.000Z', build: { commit: ' 7f0d10a2bb7532f936f1278310d01946856a568b ', dirty: true, builtAt: '2026-12-25T10:00:00.000Z' } })).toEqual(FULL);
    expect(deriveIdentity({ pid: 1, startedAt: 'x', build: { commit: 'HEAD', dirty: false, builtAt: '昨天' } })).toEqual({ commit: null, dirty: false, builtAt: null, pid: 1, startedAt: null });
  });

  it('老版本的服务没有这些字段 → null（不编一个出来）；有进程号但没有构建信息 → 构建三项是 null', () => {
    expect(deriveIdentity({ status: 'healthy', version: '2.8.7' })).toBeNull();
    expect(deriveIdentity(null)).toBeNull();
    expect(deriveIdentity({ pid: 18248, startedAt: '2026-12-25T10:00:30.000Z' })).toEqual({ commit: null, dirty: null, builtAt: null, pid: 18248, startedAt: '2026-12-25T10:00:30.000Z' });
    // 只有构建信息、没有进程号：身份仍然成立（两行里"进程"那行如实说未知）
    const onlyBuild = deriveIdentity({ build: FULL });
    expect(onlyBuild).not.toBeNull();
    expect(onlyBuild!.pid).toBeNull();
    expect(onlyBuild!.commit).toBe(FULL.commit);
  });
});

describe('两行人话', () => {
  // 时刻按本地时区显示：期望值也按同一规则算（CI 是 UTC 机器，不能写死东八区的时刻）
  const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : null);

  it('构建：短提交号 + 有未提交的改动（有的话才写）+ 构建时刻', () => {
    expect(buildText(FULL, t)).toBe(['7f0d10a', 'settings.platform.buildDirty', when(FULL.builtAt)].join(' · '));
    expect(buildText({ ...FULL, dirty: false }, t)).toBe(['7f0d10a', when(FULL.builtAt)].join(' · '));
    // 改动状态拿不到：只报提交号，不默认说"干净"；构建时刻拿不到就不写
    expect(buildText({ ...FULL, dirty: null, builtAt: null }, t)).toBe('7f0d10a');
  });

  it('构建：拿不到提交号 → 说"未知"，哪怕别的字段有', () => {
    expect(buildText({ ...FULL, commit: null }, t)).toBe('settings.platform.buildUnknown');
  });

  it('进程：进程号 + 启动时刻', () => {
    expect(processText(FULL, t)).toBe([`settings.platform.pid(18248)`, `settings.platform.startedAt(${when(FULL.startedAt)})`].join(' · '));
    expect(processText({ ...FULL, pid: null, startedAt: null }, t)).toBe('settings.platform.processUnknown');
    expect(processText({ ...FULL, startedAt: null }, t)).toBe('settings.platform.pid(18248)');
  });
});
