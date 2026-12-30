import { useEffect, useState } from 'react';
import { api } from '../api/client';
import { useI18n } from '../i18n';

type Profiles = { items?: Array<{ profileId: string; name: string; model: string }>; activeProfileId?: string };

/**
 * 任务中途换模型（B9，2026-12-30）：任务执行中，从下一个步边界起，主循环改用另一份模型配置。
 * 只在任务执行时显示（由父组件决定）；选了之后服务端回"下一步起生效"，结果写在输入框上方的提示里。
 */
export function RunModelSwitch({ runId, onNote }: { runId: string; onNote?: (text: string) => void }) {
  const { t } = useI18n();
  const [profiles, setProfiles] = useState<Profiles | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let alive = true;
    // 调用放进微任务：接口层同步抛错（比如嵌入方 / 测试的 api 对象缺这个方法）也走 catch，不把页面带崩（同 REG-82）
    Promise.resolve()
      .then(() => api.listLlmConfigs())
      .then(r => { if (alive) setProfiles(r); })
      .catch(() => { /* 读不到配置就不显示 */ });
    return () => { alive = false; };
  }, []);

  const pick = async (profileId: string) => {
    if (!profileId || busy) return;
    setBusy(true);
    try {
      const r = await api.switchRunModel(runId, profileId);
      onNote?.(t('chat.modelSwitched', { model: r.model }));
    } catch (err: any) {
      alert(t('chat.modelSwitchFailed', { message: err.message }));
    } finally {
      setBusy(false);
    }
  };

  const items = (profiles?.items ?? []).filter(p => p.profileId !== profiles?.activeProfileId);
  if (items.length === 0) return null;
  return (
    <select value="" disabled={busy} onChange={e => void pick(e.target.value)}
      aria-label={t('chat.modelSwitch')} title={t('chat.modelSwitch')}
      className="model-picker min-w-0 truncate rounded-lg px-1.5 py-1 text-xs text-fg-secondary cursor-pointer disabled:cursor-wait"
      data-testid="run-model-switch">
      <option value="">{t('chat.modelSwitch')}</option>
      {items.map(p => (
        <option key={p.profileId} value={p.profileId}>{p.name === p.model ? p.name : p.name + ' · ' + p.model}</option>
      ))}
    </select>
  );
}
