import { useEffect, useRef, useState } from 'react';
import { api } from '../api/client';
import { useI18n } from '../i18n';
import { matchesSkill, skillLabel, skillSummary, type SkillChoice } from './skill-choice';

type Choice = SkillChoice & { command?: boolean; argumentHint?: string };

export function useComposerChoices(visible: boolean) {
  const [commands, setCommands] = useState<Choice[]>([]);
  const [skills, setSkills] = useState<Choice[]>([]);
  useEffect(() => {
    if (!visible) return;
    let active = true;
    Promise.resolve().then(() => api.commands()).then(r => {
      if (active) setCommands(r.items.map(c => ({ ...c, command: true })));
    }).catch(() => { if (active) setCommands([]); });
    Promise.resolve().then(() => api.listSkills()).then(r => {
      if (active) setSkills(r.items.filter((s: Choice) => s.status !== 'deprecated'));
    }).catch(() => { if (active) setSkills([]); });
    return () => { active = false; };
  }, [visible]);
  return { commands, skills };
}

export function findChoices(choices: Choice[], query: string, t: (key: string) => string) {
  const matches = choices.filter(c => matchesSkill(c, query, t));
  const rank = (c: Choice) => c.name.toLowerCase().startsWith(query)
    || (!c.command && skillLabel(t, c.name).toLowerCase().startsWith(query)) ? 0 : 1;
  return matches.sort((a, b) => rank(a) - rank(b));
}

export function ComposerChoices({ items, index, onPick }: {
  items: Choice[];
  index: number;
  onPick: (c: Choice) => void;
}) {
  const { t } = useI18n();
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    list.current?.children[index]?.scrollIntoView?.({ block: 'nearest' });
  }, [index, items]);
  return (
    <div className="composer-choices">
      <div className="px-3 py-2 text-xs text-fg-muted">{t('chat.slashHint')}</div>
      <div role="listbox" id="composer-choices" ref={list} aria-label={t('chat.chooseSkill')} className="max-h-[34dvh] overflow-y-auto">
        {items.map((c, i) => (
          <button role="option" aria-selected={index === i} id={'choice-' + i} key={String(c.command) + c.name}
            tabIndex={-1} title={c.description} onMouseDown={e => e.preventDefault()} onClick={() => onPick(c)}>
            <span className="font-medium truncate">{c.command ? '/' + c.name : skillLabel(t, c.name)}
              {!c.command && skillLabel(t, c.name) !== c.name && <span className="block text-xs text-fg-muted truncate">{c.name}</span>}
            </span>
            <span className="text-fg-secondary truncate">{skillSummary(t, c)} {c.argumentHint}</span>
            <span className="text-xs text-fg-muted">{t(c.command ? 'chat.commandLabel' : 'chat.skillLabel')}</span>
          </button>
        ))}
      </div>
    </div>
  );
}
