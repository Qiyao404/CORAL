import { type ReactNode, useEffect, useRef } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { ChevronsLeft, ChevronsRight, Ellipsis, Inbox, Plus, Settings } from 'lucide-react';
import { useI18n } from '../i18n';
import { PaneHandle } from './ChatControls';
import { TaskFinder, toolRoutes } from './TaskFinder';

export function AssistantNav({ compact, collapse, onNew, empty, attention, connected, children }: {
  compact: boolean; collapse: () => void; onNew: () => void; empty: boolean; attention?: number;
  connected?: boolean; children: ReactNode;
}) {
  const { t } = useI18n();
  const { pathname, key } = useLocation();
  const more = useRef<HTMLDetailsElement>(null);
  useEffect(() => { if (more.current) more.current.open = false; }, [key]);
  return <aside className="history-pane desk-rail" data-compact={compact} aria-label={t('chat.history')}>
    {!compact && <PaneHandle />}
    <div className="rail-logo">
      <img src="/coral-logo.svg" alt="" /><strong>CORAL</strong>
      <button type="button" className="chat-icon" onClick={collapse} title={t(compact ? 'chat.showHistory' : 'chat.hideHistory')}
        aria-label={t(compact ? 'chat.showHistory' : 'chat.hideHistory')}>{compact ? <ChevronsRight /> : <ChevronsLeft />}</button>
    </div>
    <nav aria-label={t('app.mainNav')}>
      <button onClick={onNew} aria-label={t('chat.new')} aria-current={empty ? 'page' : undefined} title={t('chat.startNewSession')}>
        <Plus /><span>{t('chat.new')}</span>
      </button>
      <TaskFinder />
      <Link to="/follow" aria-current={pathname === '/follow' ? 'page' : undefined} title={t('app.follow')} aria-label={t('app.follow')}>
        <Inbox /><span>{t('app.follow')}</span>{!!attention && <b className="attention-count">{attention}</b>}
      </Link>
    </nav>
    <div className="rail-history" hidden={compact}>{children}</div>
    <div className="rail-foot">
      <Link to="/settings" title={t('app.nav.settings')} aria-current={pathname === '/settings' ? 'page' : undefined}>
        <Settings size={19} /><span>{t('app.nav.settings')}</span>
      </Link>
      {connected === false && <span className="rail-offline" title={t('app.ws.disconnected')} aria-label={t('app.ws.disconnected')} />}
      <details className="pop-menu" ref={more} onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) e.currentTarget.open = false; }}
        onKeyDown={e => { if (e.key === 'Escape') e.currentTarget.open = false; }}>
        <summary aria-label={t('app.moreTools')} title={t('app.moreTools')}><Ellipsis size={20} /></summary>
        <div>
          {toolRoutes.map(([path, name]) => <Link key={path} to={path} aria-current={pathname === path ? 'page' : undefined}>{t(name)}</Link>)}
        </div>
      </details>
    </div>
  </aside>;
}
