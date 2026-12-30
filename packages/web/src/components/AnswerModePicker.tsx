import { useI18n } from '../i18n';

export type AnswerMode = 'quick' | 'detailed';

/**
 * 回答模式的选择（2026-12-30，用户提出）：详细 = 现有标准（全面调查、基于真实检索）；快速 = 少调工具、直接给简明答案。
 * 默认详细；选择不写浏览器存储——重开页面回到详细，免得忘了自己切过、之后的问题都被答得很短。
 */
export function AnswerModePicker({ value, onChange }: { value: AnswerMode; onChange: (mode: AnswerMode) => void }) {
  const { t } = useI18n();
  return (
    <select
      value={value}
      onChange={e => onChange(e.target.value === 'quick' ? 'quick' : 'detailed')}
      aria-label={t('chat.answerMode.label')}
      title={t('chat.answerMode.tip')}
      data-testid="answer-mode"
      data-mode={value}
      className={`model-picker min-w-0 truncate rounded-lg px-1.5 py-1 text-xs cursor-pointer ${value === 'quick' ? 'text-brand' : 'text-fg-secondary'}`}
    >
      <option value="detailed">{t('chat.answerMode.detailed')}</option>
      <option value="quick">{t('chat.answerMode.quick')}</option>
    </select>
  );
}
