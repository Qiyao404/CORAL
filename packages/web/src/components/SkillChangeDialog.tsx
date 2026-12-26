import { useState, type ReactNode } from 'react';
import { AlertTriangle, Check, Info } from 'lucide-react';
import type { ExplainNotice, SkillChangeExplanation } from '../api/client';
import { Button, Modal, Tag, Textarea } from './ui';
import { useI18n } from '../i18n';

/**
 * 采纳之前的"改动说明"（2026-12-21）：六点——① 准备改什么 ② 为什么改 ③ 改完有什么影响 ④ 风险与检查结果
 * ⑤ 怎么恢复 ⑥ 要不要你确认。
 * ①③④⑤⑥ 的事实由平台算出来（services/skill-change-explainer.ts，只读）；② 是模型写给用户的理由，标明"未经核实"。
 * "接受"必须经过这里的「确认采纳」——不让用户在不知道改了什么的情况下点下去。
 * 「确认采纳」旁边有一个可留空的"为什么采纳"（2026-12-25）：填了的话跟采纳后的这一版技能一起保存，
 * 以后在版本历史里看得到当时为什么改。
 */

const IMPACT_CODES = ['NEW_SKILL', 'MODEL_VISIBLE_CHANGED', 'MODEL_VISIBLE_UNCHANGED', 'BODY_IS_THE_INSTRUCTION'];

function Section({ heading, children }: { heading: string; children: ReactNode }) {
  return (
    <section className="mb-4 last:mb-0">
      <h4 className="text-xs font-semibold text-fg-primary mb-1.5">{heading}</h4>
      <div className="text-xs leading-relaxed text-fg-secondary space-y-1.5">{children}</div>
    </section>
  );
}

export function SkillChangeDialog({
  kindLabel, skillName, rationale, experience, explanation, stale, error, decideError, busy, onClose, onConfirm, onRetry,
}: {
  kindLabel: string;
  skillName: string;
  /** 提议自带的理由（模型写的） */
  rationale: string;
  experience?: { cue: string; lesson: string; evidence: string; confidence: number };
  explanation: SkillChangeExplanation | null;
  /** 过期：提议起草之后技能又改过——草案是对着旧版写的（只提示，不拦） */
  stale?: boolean;
  /** 改动说明没取到时的原因 */
  error: string | null;
  /** 点了「确认采纳」但被拒时的原因（比如去掉了安全声明）——说明留在眼前，用户知道为什么 */
  decideError?: string | null;
  busy: boolean;
  onClose: () => void;
  /** reason：用户填的采纳理由，两头空白去掉（没填就是空串） */
  onConfirm: (reason: string) => void;
  onRetry: () => void;
}) {
  const { t } = useI18n();
  const [reason, setReason] = useState('');
  const noticeText = (n: ExplainNotice) => {
    const params = { ...(n.params ?? {}) };
    // 没写脚本入口时别让句子中间空一块
    if ('script' in params && !params.script) params.script = '—';
    if (params.effect) params.effect = t(`evo.explain.effect.${params.effect}`);
    return t(`evo.explain.notice.${n.code}`, params);
  };
  const notices = explanation?.notices ?? [];
  const impacts = notices.filter(n => IMPACT_CODES.includes(n.code));
  const risks = notices.filter(n => !IMPACT_CODES.includes(n.code) && n.level === 'warn');
  const checks = notices.filter(n => !IMPACT_CODES.includes(n.code) && n.level !== 'warn');
  const descriptionChanged = explanation?.parts.description;
  // 新技能草案没有"现在"这一版：各项标"新增"；脚本在不在单独说
  const isNew = explanation?.kind === 'skill_new';
  const effectDeclared = notices.some(n => n.code === 'EFFECT_ADDED');
  const scriptMissing = notices.some(n => n.code === 'SCRIPT_MISSING');
  const mark = (state: 'new' | 'changed' | 'same' | 'declared' | 'none' | 'missing') => {
    const text = { new: 'evo.explain.new', changed: 'evo.explain.changed', same: 'evo.explain.same', declared: 'evo.explain.declared', none: 'evo.explain.none', missing: 'evo.explain.missing' }[state];
    const variant = { new: 'brand', changed: 'brand', same: 'default', declared: 'info', none: 'default', missing: 'danger' }[state] as 'brand' | 'default' | 'info' | 'danger';
    return <Tag variant={variant} className="shrink-0">{t(text)}</Tag>;
  };
  const rev = (changed: boolean | undefined) => (changed ? mark('changed') : mark('same'));
  const row = (labelKey: string, tag: ReactNode) => (
    <div className="flex items-start justify-between gap-3 py-1 border-b border-glass-border/60 last:border-0">
      <span>{t(labelKey)}</span>
      {tag}
    </div>
  );

  return (
    <Modal
      open
      onClose={onClose}
      width="max-w-2xl"
      title={`${t('evo.explain.title')} · ${kindLabel} · ${skillName}`}
      footer={(
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>{t('evo.explain.close')}</Button>
          <Button onClick={() => onConfirm(reason.trim())} disabled={!explanation || busy} loading={busy} icon={<Check className="w-3.5 h-3.5" />}>
            {t('evo.explain.confirm')}
          </Button>
        </>
      )}
    >
      <div className="max-h-[min(65dvh,640px)] overflow-y-auto pr-1">
        {decideError && <p className="text-xs text-status-danger mb-3">{decideError}</p>}
        {stale && (
          <p className="text-xs text-status-warn mb-3 flex gap-1.5">
            <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
            <span>{t('evo.staleDetail', { skill: skillName })}</span>
          </p>
        )}
        {error && (
          <p className="text-xs text-status-danger mb-3">
            {t('evo.explain.failed', { error })}
            <button type="button" className="underline ml-2 cursor-pointer" onClick={onRetry}>{t('evo.explain.retry')}</button>
          </p>
        )}
        {!explanation && !error && <p className="text-xs text-fg-muted">{t('evo.explain.loading')}</p>}
        {explanation && (
          <>
            <Section heading={t('evo.explain.s1')}>
              <div className="rounded-lg border border-glass-border px-2.5 py-1">
                {row('evo.explain.part.description', isNew ? mark('new') : rev(explanation.parts.description))}
                {row('evo.explain.part.inputSchema', isNew ? mark('new') : rev(explanation.parts.inputSchema))}
                {row('evo.explain.part.effects', isNew ? (effectDeclared ? mark('declared') : mark('none')) : rev(explanation.parts.effects))}
                {row(explanation.after.executionMode === 'script' ? 'evo.explain.part.body' : 'evo.explain.part.bodyInstruction', isNew ? mark('new') : rev(explanation.parts.body))}
                {row('evo.explain.part.version', isNew ? mark('new') : rev(explanation.parts.version))}
                {explanation.after.executionMode === 'script' && row(isNew ? 'evo.explain.part.scriptNew' : 'evo.explain.part.script', scriptMissing ? mark('missing') : mark(isNew ? 'new' : 'same'))}
              </div>
              <p className="text-fg-muted">{t('evo.explain.lines', explanation.lines)}</p>
              {/* 简介是模型选工具的唯一依据：变了（或者是新技能）就给出来——修订的并排对照，新技能只给"改后"（各自限高、内部可滚） */}
              {descriptionChanged && (
                <div className={`grid gap-2 ${isNew ? '' : 'grid-cols-2'}`}>
                  {!isNew && (
                    <div className="rounded-lg bg-bg-panel/60 border border-glass-border p-2">
                      <div className="text-fg-disabled mb-1">{t('evo.explain.before')}</div>
                      <p className="whitespace-pre-wrap break-words max-h-32 overflow-y-auto">{explanation.before?.description}</p>
                    </div>
                  )}
                  <div className="rounded-lg bg-bg-panel/60 border border-brand/40 p-2">
                    <div className="text-fg-disabled mb-1">{t('evo.explain.after')}</div>
                    <p className="whitespace-pre-wrap break-words max-h-32 overflow-y-auto">{explanation.after.description}</p>
                  </div>
                </div>
              )}
            </Section>

            <Section heading={t('evo.explain.s2')}>
              <p className="text-[11px] text-fg-muted">{t('evo.explain.byModel')}</p>
              <p className="whitespace-pre-wrap break-words">{rationale || t('evo.explain.noReason')}</p>
              {experience && (
                <p className="text-fg-muted">{t('evo.cue')}: {experience.cue} · {t('evo.lesson')}: {experience.lesson}</p>
              )}
            </Section>

            <Section heading={t('evo.explain.s3')}>
              {impacts.map((n, i) => (
                <p key={i} className="flex gap-1.5"><Info className="w-3.5 h-3.5 shrink-0 mt-0.5 text-status-info" />{noticeText(n)}</p>
              ))}
            </Section>

            <Section heading={t('evo.explain.s4')}>
              <div>
                <div className="text-fg-muted mb-0.5">{t('evo.explain.risks')}</div>
                {risks.length === 0
                  ? <p className="text-status-success">{t('evo.explain.allClear')}</p>
                  : risks.map((n, i) => (
                    <p key={i} className="flex gap-1.5"><AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5 text-status-warn" />{noticeText(n)}</p>
                  ))}
              </div>
              {checks.length > 0 && (
                <div>
                  <div className="text-fg-muted mb-0.5">{t('evo.explain.checks')}</div>
                  <ul className="list-disc pl-4 space-y-0.5">
                    {checks.map((n, i) => <li key={i}>{noticeText(n)}</li>)}
                  </ul>
                </div>
              )}
            </Section>

            <Section heading={t('evo.explain.s5')}>
              <p>{explanation.kind === 'skill_new'
                ? t('evo.explain.rollbackNew')
                : t('evo.explain.rollback', { count: explanation.rollback.historyVersions })}</p>
            </Section>

            <Section heading={t('evo.explain.s6')}>
              <p>{t('evo.explain.s6.text')}</p>
            </Section>

            <Section heading={t('evo.reasonLabel')}>
              <Textarea
                data-testid="evo-reason"
                value={reason}
                maxLength={500}
                rows={2}
                placeholder={t('evo.reasonPlaceholder')}
                onChange={e => setReason(e.target.value)}
                className="text-xs leading-relaxed border border-glass-border"
              />
            </Section>
          </>
        )}
      </div>
    </Modal>
  );
}
