import { useEffect, useRef, type ReactNode } from 'react';
import { X } from 'lucide-react';
import { useI18n } from '../i18n';

export function AssistantDialog({ title, children, close, drawer, footer }: {
  title: string; children: ReactNode; close: () => void; drawer?: boolean; footer?: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const { t } = useI18n();
  useEffect(() => {
    const el = ref.current!;
    el.showModal();
    return () => el.close();
  }, []);
  return (
    <dialog ref={ref} aria-label={title} className={drawer ? 'assistant-dialog side-sheet' : 'assistant-dialog'}
      onCancel={e => { e.preventDefault(); close(); }} onClick={e => { if (e.target === ref.current) close(); }}>
      <div>
        <header><h2>{title}</h2><button type="button" className="chat-icon" onClick={close} aria-label={t('app.close')}><X size={19} /></button></header>
        <div className="dialog-content">{children}</div>
        {footer && <footer>{footer}</footer>}
      </div>
    </dialog>
  );
}
