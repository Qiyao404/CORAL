import { useEffect, useState } from 'react';
import { useI18n } from '../i18n';
import { api } from '../api/client';
import { AssistantDialog } from './AssistantDialog';
import { Button, Input, Select } from './ui';

export interface Repeat {
  id?: string; name: string; goal: string; spec?: string;
  offsetMinutes?: number; timeZone?: string;
}

// 五段计划由服务端按本机时区解释。跨午夜时星期也要一起移动。
export function shiftTime(minutes: number, day: number, delta: number) {
  const next = minutes + delta;
  return { minutes: (next % 1440 + 1440) % 1440, day: day < 0 ? -1 : (day + Math.floor(next / 1440) + 7) % 7 };
}
export function repeatTime(spec: string, offset?: number) {
  const [m, h, , , d] = spec.split(' ');
  const shift = offset === undefined ? 0 : offset - new Date().getTimezoneOffset();
  const { minutes, day } = shiftTime(+h * 60 + +m, d === '*' ? -1 : Number(d), shift);
  const time = [Math.floor(minutes / 60), minutes % 60].map(n => String(n).padStart(2, '0')).join(':');
  return { day, time };
}

export function RepeatDialog({ draft, close, onSaved }: { draft: Repeat; close: () => void; onSaved: () => void }) {
  const { t } = useI18n();
  const [name, setName] = useState(draft.name);
  const [goal, setGoal] = useState(draft.goal);
  const initial = draft.spec ? repeatTime(draft.spec, draft.offsetMinutes) : { day: -1, time: '09:00' };
  const [day, setDay] = useState(initial.day);
  const [time, setTime] = useState(initial.time);
  const [zone, setZone] = useState<Pick<Repeat, 'offsetMinutes' | 'timeZone'> | null>(draft.id ? draft : null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    if (draft.id) return;
    let ignore = false;
    api.listTriggers().then(data => { if (!ignore) setZone(data); })
      .catch(() => { if (!ignore) setError(t('repeat.readError')); });
    return () => { ignore = true; };
  }, [draft.id]);
  const save = async () => {
    if (busy || !zone || !name.trim() || !goal.trim() || !time) return;
    const [h, m] = time.split(':').map(Number);
    const delta = zone.offsetMinutes === undefined ? 0 : new Date().getTimezoneOffset() - zone.offsetMinutes;
    const value = shiftTime(h * 60 + m, day, delta);
    const spec = `${value.minutes % 60} ${Math.floor(value.minutes / 60)} * * ${value.day < 0 ? '*' : value.day}`;
    setBusy(true);
    try {
      if (draft.id) await api.editRepeat(draft.id, { name: name.trim(), spec, goal: goal.trim() });
      else await api.createTrigger({ name: name.trim(), spec, kind: 'cron', action: { mode: 'free', goal: goal.trim(), freshSession: true } });
      onSaved();
    } catch (err: any) {
      setError(err?.message || t('repeat.error'));
      setBusy(false);
    }
  };
  return <AssistantDialog title={t(draft.id ? 'repeat.edit' : 'repeat.title')} close={() => { if (!busy) close(); }}
    footer={<>
      <Button variant="ghost" onClick={close} disabled={busy}>{t('chat.cancel')}</Button>
      <Button data-save-repeat onClick={save} disabled={busy || !zone || !name.trim() || !goal.trim() || !time}>
        {t(draft.id ? 'repeat.save' : 'repeat.create')}
      </Button>
    </>}>
    <div className="repeat-form">
      <label>{t('repeat.name')}<Input value={name} onChange={e => setName(e.target.value)} /></label>
      <label>{t('repeat.requirement')}<textarea rows={5} value={goal} onChange={e => setGoal(e.target.value)} /></label>
      <div className="flex gap-3">
        <label>{t('repeat.interval')}<Select value={day} onChange={e => setDay(+e.target.value)}>
          <option value="-1">{t('repeat.daily')}</option>
          {t('repeat.days').split(',').map((text, i) => <option key={i} value={i}>{t('repeat.weekly')} · {text}</option>)}
        </Select></label>
        <label>{t('repeat.time')}<Input type="time" value={time} onChange={e => setTime(e.target.value)} /></label>
      </div>
      {zone?.timeZone && <small>{t('repeat.zone', { zone: zone.timeZone })}</small>}
      <p>{t('repeat.new')}</p>
      {error && <p role="alert">{error}</p>}
    </div>
  </AssistantDialog>;
}
