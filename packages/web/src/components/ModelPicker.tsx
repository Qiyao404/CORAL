import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api/client';
import { useI18n } from '../i18n';

type Configs = {
  activeProfileId: string;
  items: Array<{ profileId: string; name: string; model: string; hasApiKey?: boolean }>;
};

export function ModelPicker({ onNeedsSetup }: { onNeedsSetup?: (needs: boolean) => void }) {
  const { t } = useI18n();
  const [profiles, setProfiles] = useState<Configs>();
  const [switching, setSwitching] = useState(false);
  useEffect(() => {
    let cancelled = false;
    const changed = (e: Event) => {
      cancelled = true;
      setProfiles((e as CustomEvent<Configs>).detail);
    };
    window.addEventListener('coral:models-changed', changed);
    const load = async () => {
      try {
        const result = await api.listLlmConfigs();
        if (!cancelled) setProfiles(result);
      } catch { /* 网络不可用时不显示过期配置 */ }
    };
    void load();
    return () => { cancelled = true; window.removeEventListener('coral:models-changed', changed); };
  }, []);

  const switchTo = async (id: string) => {
    if (switching) return;
    setSwitching(true);
    try {
      const detail = await api.activateLlmConfig(id);
      window.dispatchEvent(new CustomEvent('coral:models-changed', { detail }));
    } catch (err: any) { alert(t('app.model.switchFailed') + ' · ' + err.message); }
    finally { setSwitching(false); }
  };

  useEffect(() => {
    if (!profiles) return;
    const active = profiles.items?.find(p => p.profileId === profiles.activeProfileId);
    onNeedsSetup?.(!active || active.hasApiKey === false);
  }, [profiles, onNeedsSetup]);

  if (!profiles) return null;
  if (!profiles.items?.length) return <Link to="/settings" className="text-xs text-fg-muted">{t('app.model.none')}</Link>;
  const current = profiles.items.find(p => p.profileId === profiles.activeProfileId);
  return (
    <select value={profiles.activeProfileId} disabled={switching}
      onChange={e => switchTo(e.target.value)}
      aria-label={t('app.model.switchTip')} title={[current?.model, t('app.model.switchTip')].filter(Boolean).join(' · ')}
      className="model-picker min-w-0 truncate rounded-lg px-1.5 py-1 text-xs text-fg-secondary cursor-pointer disabled:cursor-wait">
      {profiles.items.map(p => (
        <option key={p.profileId} value={p.profileId}>{p.name === p.model ? p.name : p.name + ' · ' + p.model}</option>
      ))}
    </select>
  );
}
