import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Bookmark, Repeat2 } from 'lucide-react';
import { useI18n } from '../i18n';
import { RepeatDialog } from './RepeatDialog';

// 只提取目标的首行作可编辑草稿。不附带原材料、回答、历史会话或工作区权限。
export function reusableGoal(goal: string): string {
  const first = goal.trim().split(/\r?\n|```/, 1)[0];
  if (/(?:密[钥码]|口令|api.?key|password|bearer\s|token\s*[:=]|https?:\/\/|@\S|[a-z]:[\\/]|[^\s]+\.(?:docx?|xlsx?|pptx?|pdf|csv|md|txt|json)\b)/i.test(first)) return '';
  return first.length > 240 ? '' : first;
}

export function ReuseActions({ goal }: { goal: string }) {
  const { t } = useI18n();
  const [show, setShow] = useState(false);
  const [saved, setSaved] = useState(false);
  const seed = reusableGoal(goal);
  return <>
    <Link to="/skill-builder" state={{ method: t('chat.method', { goal: seed }) }}><Bookmark size={17} />{t('chat.saveSkill')}</Link>
    {saved ? <Link to="/follow"><Repeat2 size={17} />{t('repeat.saved')}</Link>
      : <button onClick={() => setShow(true)}><Repeat2 size={17} />{t('repeat.title')}</button>}
    {show && <RepeatDialog draft={{ name: seed.slice(0, 28), goal: seed }}
      close={() => setShow(false)} onSaved={() => { setShow(false); setSaved(true); }} />}
  </>;
}
