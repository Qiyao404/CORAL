import { useEffect, useState } from 'react';
import { Sparkles, Check, X, FileDiff, UserPlus, GitBranch, Lightbulb, AlertTriangle, Eye } from 'lucide-react';
import { api, type SkillChangeExplanation } from '../api/client';
import { Card, Button, Tag } from './ui';
import { useI18n } from '../i18n';
import { SkillChangeDialog } from './SkillChangeDialog';

/**
 * 演化提议卡（自进化闭环的人审面）：
 * 运行后蒸馏管线产出的提议——技能修订 / 新技能草案 / 画像增补。
 * 只展示不代决：接受才落盘（技能旧版备份 .history/，热加载），拒绝归档。
 *
 * 技能类提议（2026-12-21）：「看改动说明」打开六点说明（改什么 / 为什么 / 有什么影响 / 风险 / 怎么恢复 / 要不要确认），
 * 看完点「确认采纳」才落盘——不让用户在不知道改了什么的情况下点"接受"。卡片上先用一句话给出结论
 * （模型看得到的部分变不变）和要注意的项数。「拒绝」照旧一键：拒绝不改任何东西。
 * 「确认采纳」旁可以填一句"为什么采纳"（可留空，2026-12-25）：随采纳后的那一版技能一起保存。
 */

type Kind = 'skill_revision' | 'skill_new' | 'profile_update' | 'memory_rewrite';
/** 一条技能提议的改动说明：拿到了，或者没取到（带原因） */
type ExplainState = { explanation: SkillChangeExplanation } | { error: string };
const SKILL_KINDS: Kind[] = ['skill_revision', 'skill_new'];

interface Experience {
  cue: string;
  lesson: string;
  evidence: string;
  confidence: number;
}

interface Proposal {
  id: string;
  kind: Kind;
  runId: string;
  skillName?: string;
  rationale: string;
  content: unknown;
  /** 经验条目（cue/lesson/evidence/confidence）—— 存量提议可能没有 */
  experience?: Experience;
  /** 过期：经验是对着旧版技能写的，技能起草后改过（服务端现算；老提议没有这个字段 = 无从判断） */
  experienceStale?: boolean;
  status: string;
  createdAt: string;
}

const KIND_ICON: Record<Kind, typeof GitBranch> = {
  skill_revision: FileDiff,
  skill_new: GitBranch,
  profile_update: UserPlus,
  memory_rewrite: Lightbulb,
};

export function EvolutionProposals({ kinds }: { kinds: Kind[] }) {
  const { t } = useI18n();
  const [items, setItems] = useState<Proposal[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState('');
  const [expanded, setExpanded] = useState<string | null>(null);
  /** 每条技能提议的改动说明——卡片上的一句话结论取自这里 */
  const [explains, setExplains] = useState<Record<string, ExplainState>>({});
  /** 正在看改动说明的那条 */
  const [reviewing, setReviewing] = useState<Proposal | null>(null);
  const [decideError, setDecideError] = useState<string | null>(null);

  const loadExplain = async (pending: Proposal[]) => {
    for (const p of pending) {
      if (!SKILL_KINDS.includes(p.kind)) continue;
      try {
        const r = await api.getEvolutionProposalExplanation(p.id);
        setExplains(prev => ({ ...prev, [p.id]: { explanation: r.explanation } }));
      } catch (err: any) {
        setExplains(prev => ({ ...prev, [p.id]: { error: err?.message ?? String(err) } }));
      }
    }
  };

  const load = async () => {
    try {
      const r = await api.getEvolutionProposals('pending');
      const pending = (r.items ?? []).filter(p => kinds.includes(p.kind));
      setItems(pending);
      void loadExplain(pending);
    } catch { /* 静默 */ }
  };
  useEffect(() => { load(); }, []);

  const decide = async (id: string, accept: boolean, reason = '') => {
    setBusy(id);
    setMessage('');
    setDecideError(null);
    try {
      // 没填理由就不带 reason：请求的形状与从前一致
      const r = reason ? await api.decideEvolutionProposal(id, accept, { reason }) : await api.decideEvolutionProposal(id, accept);
      setMessage(r.message ?? '');
      setReviewing(null);
      await load();
    } catch (err: any) {
      // 在改动说明里点的「确认采纳」被拒：说明留在眼前，把原因写在这里；其余情况照旧显示在卡上
      if (reviewing?.id === id) setDecideError(err.message);
      else setMessage(err.message);
    } finally {
      setBusy(null);
    }
  };

  // 最后一条提议处理完之后卡片不跟着消失：结果提示还得让人看见
  if (items.length === 0 && !message) return null;

  return (
    <Card className="mb-6 border-brand/30">
      <h3 className="font-heading font-semibold text-fg-primary mb-1 flex items-center gap-2">
        <Sparkles className="w-4 h-4 text-brand" /> {t('evo.title')}
        {items.length > 0 && <Tag variant="brand">{items.length}</Tag>}
      </h3>
      {items.length > 0 && <p className="text-xs text-fg-muted mb-3">{t('evo.subtitle')}</p>}
      {message && <p className="text-xs text-status-success mb-2">{message}</p>}
      <div className="space-y-2">
        {items.map(p => {
          const Icon = KIND_ICON[p.kind] ?? Sparkles;
          const isSkill = SKILL_KINDS.includes(p.kind);
          const state = explains[p.id];
          const got = state && 'explanation' in state ? state.explanation : null;
          const warnCount = got?.notices.filter(n => n.level === 'warn').length ?? 0;
          const verdictKey = !got
            ? 'evo.verdict.unknown'
            : got.kind === 'skill_new' ? 'evo.verdict.new' : got.modelVisible ? 'evo.verdict.changed' : 'evo.verdict.unchanged';
          const body = p.kind === 'profile_update'
            ? Array.isArray(p.content) ? (p.content as Array<any>).map(i => `${i.field}: ${i.value}`).join('\n') : ''
            : String(p.content ?? '');
          return (
            <div key={p.id} className="p-3 rounded-lg border border-glass-border bg-bg-panel/40">
              <div className="flex items-start justify-between gap-3">
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2 mb-1">
                    <Icon className="w-3.5 h-3.5 text-brand shrink-0" />
                    <span className="text-sm font-medium text-fg-primary">
                      {p.kind === 'profile_update'
                        ? t('evo.kindProfile')
                        : p.kind === 'memory_rewrite'
                          ? `${t('evo.kindMemory')}${p.skillName ? ` · ${p.skillName}` : ''}`
                          : `${t(p.kind === 'skill_revision' ? 'evo.kindRevision' : 'evo.kindNew')}${p.skillName ? ` · ${p.skillName}` : ''}`}
                    </span>
                    <span className="text-[11px] text-fg-disabled">{new Date(p.createdAt).toLocaleString()}</span>
                  </div>
                  {isSkill && (
                    <div className="flex flex-wrap items-center gap-1.5 mb-1" data-testid={`evo-verdict-${p.id}`}>
                      <Tag variant={!got ? 'default' : warnCount > 0 ? 'warn' : 'info'}>{t(verdictKey)}</Tag>
                      {warnCount > 0 && (
                        <span className="text-[11px] text-status-warn inline-flex items-center gap-1">
                          <AlertTriangle className="w-3 h-3" />{t('evo.warnCount', { count: warnCount })}
                        </span>
                      )}
                      {state && 'error' in state && <span className="text-[11px] text-status-danger">{t('evo.explain.failed', { error: state.error })}</span>}
                    </div>
                  )}
                  <p className="text-xs text-fg-secondary">{p.rationale}</p>
                  {p.experience && (
                    <div className="mt-2 rounded-md border border-glass-border bg-bg-panel/60 px-2.5 py-2 text-[11px] leading-relaxed">
                      <div className="flex items-center gap-1.5 mb-1 text-fg-muted">
                        <Lightbulb className="w-3 h-3 text-amber-400" />
                        <span>{t('evo.experienceTitle')}</span>
                        <span className="ml-auto">{t('evo.confidence')}: {Math.round(p.experience.confidence * 100)}%</span>
                      </div>
                      {p.experienceStale === true && (
                        <p className="mb-1 text-status-warn" data-testid={`evo-stale-${p.id}`}>{t('evo.stale')}</p>
                      )}
                      <div className="grid grid-cols-[auto_1fr] gap-x-2 gap-y-0.5">
                        <span className="text-fg-disabled">{t('evo.cue')}</span><span className="text-fg-secondary">{p.experience.cue}</span>
                        <span className="text-fg-disabled">{t('evo.lesson')}</span><span className="text-fg-secondary">{p.experience.lesson}</span>
                        <span className="text-fg-disabled">{t('evo.evidence')}</span><span className="text-fg-secondary">{p.experience.evidence}</span>
                      </div>
                    </div>
                  )}
                  {p.kind !== 'profile_update' && (
                    <button
                      type="button"
                      className="text-[11px] text-brand hover:underline cursor-pointer mt-1"
                      onClick={() => setExpanded(expanded === p.id ? null : p.id)}
                    >
                      {expanded === p.id ? t('evo.collapse') : t('evo.expand')}
                    </button>
                  )}
                  {expanded === p.id && (
                    <pre className="mt-2 text-[11px] font-mono bg-bg-panel/70 border border-glass-border rounded-lg p-2.5 max-h-64 overflow-auto whitespace-pre-wrap">{body}</pre>
                  )}
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  {isSkill ? (
                    // 技能类：先看改动说明，确认在里面
                    <Button size="sm" disabled={busy === p.id} onClick={() => { setDecideError(null); setReviewing(p); }} icon={<Eye className="w-3.5 h-3.5" />}>
                      {t('evo.review')}
                    </Button>
                  ) : (
                    <Button size="sm" disabled={busy === p.id} onClick={() => decide(p.id, true)} icon={<Check className="w-3.5 h-3.5" />}>
                      {t('evo.accept')}
                    </Button>
                  )}
                  <Button size="sm" variant="ghost" disabled={busy === p.id} onClick={() => decide(p.id, false)} icon={<X className="w-3.5 h-3.5" />}>
                    {t('evo.reject')}
                  </Button>
                </div>
              </div>
            </div>
          );
        })}
      </div>
      {reviewing && (() => {
        const state = explains[reviewing.id];
        return (
          <SkillChangeDialog
            kindLabel={t(reviewing.kind === 'skill_revision' ? 'evo.kindRevision' : 'evo.kindNew')}
            skillName={reviewing.skillName ?? ''}
            rationale={reviewing.rationale}
            experience={reviewing.experience}
            explanation={state && 'explanation' in state ? state.explanation : null}
            stale={reviewing.experienceStale === true}
            error={state && 'error' in state ? state.error : null}
            decideError={decideError}
            busy={busy === reviewing.id}
            onClose={() => { setReviewing(null); setDecideError(null); }}
            onConfirm={reason => decide(reviewing.id, true, reason)}
            onRetry={() => {
              setExplains(prev => { const next = { ...prev }; delete next[reviewing.id]; return next; });
              void loadExplain([reviewing]);
            }}
          />
        );
      })()}
    </Card>
  );
}
