import { existsSync, readFileSync } from 'fs';
import matter from 'gray-matter';

/**
 * 效果声明（2026-12-20）：技能清单里描述"这个技能会带来什么"的三个字段。
 * 平台拿它们做两件事：
 *  · accepts_code / sandboxed：声明了"接收模型代码"的技能，有沙箱才自动执行；
 *    没有沙箱直接拒绝执行并升级为人工审批（tools/skill-tool.ts）。丢掉 accepts_code 这一行，
 *    等于让模型代码绕过审批。
 *  · brings_external_content：技能带回的外部内容，之后写进记忆时按"外部来源"记。丢掉这一行，来源标记就没了。
 *
 * 为什么要这个模块：一次"平台推荐、用户接受"的技能修订，把清单里的 brings_external_content 整行丢了——
 * 界面上一切正常，防护却没了。所以修订一份已有的技能时，这三行只许保留（或新增），不许悄悄丢掉，
 * 除非调用方明确说可以。
 *
 * 谁在用：落盘函数 writeSkillAtomic（编辑接口、技能生成器的覆盖提交、习惯晋升都走它），
 * 以及技能导入器（它是另一套换目录的代码，带着同一条检查）。
 */

export const EFFECT_DECLARATIONS = ['accepts_code', 'sandboxed', 'brings_external_content'] as const;
export type EffectDeclaration = (typeof EFFECT_DECLARATIONS)[number];

const EFFECT_LABEL: Record<EffectDeclaration, string> = {
  accepts_code: '接收模型代码',
  sandboxed: '沙箱',
  brings_external_content: '带回外部内容',
};

/** 一份清单里声明为 true 的效果字段 */
export function declaredEffects(frontmatter: Record<string, unknown> | null | undefined): EffectDeclaration[] {
  return EFFECT_DECLARATIONS.filter(key => frontmatter?.[key] === true);
}

/** 用 next 替换 previous 时丢掉了哪些效果声明（原来有，新的没有、或不再是 true） */
export function droppedEffectDeclarations(
  previous: Record<string, unknown> | null | undefined,
  next: Record<string, unknown> | null | undefined,
): EffectDeclaration[] {
  return declaredEffects(previous).filter(key => next?.[key] !== true);
}

/**
 * 读一份已落盘清单的 frontmatter。读不出来（文件缺失、YAML 坏了）返回空对象——
 * 无从比较就不拦，别把"修好一份坏清单"的路也堵死。
 */
export function readSkillFrontmatter(skillMd: string): Record<string, unknown> {
  try {
    return existsSync(skillMd) ? (matter(readFileSync(skillMd, 'utf-8')).data ?? {}) : {};
  } catch {
    return {};
  }
}

/** 被拒时回给调用方的话：点名丢了哪几行、为什么不能丢、确实要去掉该怎么办 */
export function effectsDroppedMessage(skillName: string, dropped: EffectDeclaration[]): string {
  const lines = dropped.map(key => `${key}（${EFFECT_LABEL[key]}）`).join('、');
  return `技能 "${skillName}" 的清单声明过 ${lines}，这次保存没有带上。` +
    '这些声明决定模型代码要不要人工审批、外部内容带不带来源标记，修订时请原样保留在清单里；' +
    '确实要去掉，请在请求里明确写 allowEffectDrop: true。';
}

export class SkillEffectsDroppedError extends Error {
  code = 'SKILL_EFFECTS_DROPPED';
  constructor(readonly skillName: string, readonly dropped: EffectDeclaration[]) {
    super(effectsDroppedMessage(skillName, dropped));
    this.name = 'SkillEffectsDroppedError';
  }
}
