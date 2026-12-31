import { BrowserRouter, Routes, Route, Link, useLocation } from 'react-router-dom';
import { lazy, Suspense, useEffect, useState } from 'react';
import {
  LayoutDashboard,
  ListChecks,
  Sparkles,
  MessageSquare,
  Settings as SettingsIcon,
  Wand2,
  PanelLeftOpen,
  PanelLeftClose,
  Sun,
  Moon,
  Monitor,
  GitBranch,
  ShieldAlert,
  Plug,
  History,
  Languages,
  Webhook,
} from 'lucide-react';
import { useGlobalStream } from './hooks/useGlobalStream';
import { ConnectionDot } from './components/ui';
import { ErrorBoundary } from './components/ErrorBoundary';
import { useTheme } from './contexts/ThemeContext';
import { useI18n } from './i18n';
import { api } from './api/client';
import { TaskFinder } from './components/TaskFinder';
import { ModelPicker } from './components/ModelPicker';

const DashboardPage = lazy(() => import('./pages/DashboardPage'));
const TasksPage = lazy(() => import('./pages/TasksPage'));
const TaskDetailPage = lazy(() => import('./pages/TaskDetailPage'));
const SkillsPage = lazy(() => import('./pages/SkillsPage'));
const ChatPage = lazy(() => import('./pages/ChatPage'));
const WorkflowPage = lazy(() => import('./pages/WorkflowPage'));
const ApprovalsPage = lazy(() => import('./pages/ApprovalsPage'));
const ConnectorsPage = lazy(() => import('./pages/ConnectorsPage'));
const TimeTravelPage = lazy(() => import('./pages/TimeTravelPage'));
const SettingsPage = lazy(() => import('./pages/SettingsPage'));
const SkillBuilderPage = lazy(() => import('./pages/SkillBuilderPage'));
const HooksPage = lazy(() => import('./pages/HooksPage'));

const NAV_KEYS = [
  { path: '/', key: 'app.nav.dashboard', icon: LayoutDashboard },
  { path: '/chat', key: 'app.nav.chat', icon: MessageSquare },
  { path: '/tasks', key: 'app.nav.tasks', icon: ListChecks },
  { path: '/approvals', key: 'app.nav.approvals', icon: ShieldAlert },
  { path: '/skills', key: 'app.nav.skills', icon: Sparkles },
  { path: '/skill-builder', key: 'app.nav.skillBuilder', icon: Wand2 },
  { path: '/workflows', key: 'app.nav.workflow', icon: GitBranch },
  { path: '/connectors', key: 'app.nav.connectors', icon: Plug },
  { path: '/hooks', key: 'app.nav.hooks', icon: Webhook },
  { path: '/time-travel', key: 'app.nav.timeTravel', icon: History },
  { path: '/settings', key: 'app.nav.settings', icon: SettingsIcon },
];

function ThemeQuickToggle() {
  const { mode, effective, setMode, toggle } = useTheme();
  const { t } = useI18n();
  const Icon = effective === 'dark' ? Sun : Moon;
  const modeText = mode === 'system' ? t('app.theme.system') : mode === 'dark' ? t('app.theme.dark') : t('app.theme.light');
  const tip = `${t('app.theme.current', { mode: modeText })}（${t('app.theme.clickToToggle')}）`;
  return (
    <div className="flex items-center gap-1">
      <button
        type="button"
        title={tip}
        aria-label={tip}
        onClick={toggle}
        className="flex-1 inline-flex items-center justify-center gap-2 px-2 py-1.5 rounded-lg text-xs text-fg-secondary hover:bg-bg-elev/40 hover:text-fg-primary transition-colors cursor-pointer border border-transparent hover:border-glass-border"
      >
        <Icon className="w-4 h-4" />
        <span>{effective === 'dark' ? t('app.theme.dark') : t('app.theme.light')}</span>
      </button>
      <button
        type="button"
        title={t('app.theme.system')}
        aria-label={t('app.theme.system')}
        onClick={() => setMode('system')}
        className={`p-1.5 rounded-lg transition-colors cursor-pointer border ${
          mode === 'system'
            ? 'bg-brand-soft text-brand border-brand/20'
            : 'text-fg-muted hover:bg-bg-elev/40 hover:text-fg-primary border-transparent'
        }`}
      >
        <Monitor className="w-3.5 h-3.5" />
      </button>
    </div>
  );
}

/** 语言一键切换（中/英）— 与主题切换并排 */
function LangQuickToggle() {
  const { lang, toggle, t } = useI18n();
  const label = lang === 'zh' ? 'English' : '中文';
  const tip = t('app.lang.toggleTip');
  return (
    <button
      type="button"
      title={tip}
      aria-label={label}
      onClick={toggle}
      className="inline-flex items-center justify-center gap-2 px-2 py-1.5 rounded-lg text-xs text-fg-secondary hover:bg-bg-elev/40 hover:text-fg-primary transition-colors cursor-pointer border border-transparent hover:border-glass-border"
    >
      <Languages className="w-4 h-4" />
      <span>{label}</span>
    </button>
  );
}

function Sidebar({ wsConnected, runningTasks }: ReturnType<typeof useGlobalStream>) {
  const location = useLocation();
  const chat = location.pathname === '/chat';
  const [compact, setCompact] = useState<boolean | null>(null);
  const rail = compact ?? chat;
  const { t } = useI18n();

  return (
    <aside className="app-sidebar bg-bg-panel flex flex-col shrink-0 h-dvh sticky top-0 shadow-sidebar" data-compact={rail}>
      <div className="nav-brand flex items-center gap-2.5 px-4 h-16 shrink-0">
        <img src="/coral-logo.svg" alt="CORAL" className="w-8 h-8 rounded-xl" />
        <span className="expanded-only font-heading font-bold tracking-tight text-lg">CORAL</span>
        <button className="flex ml-auto nav-toggle" onClick={() => setCompact(!rail)}
          aria-label={t(rail ? 'app.expand' : 'app.collapse')} title={t(rail ? 'app.expand' : 'app.collapse')}>
          {rail ? <PanelLeftOpen className="w-4 h-4" /> : <PanelLeftClose className="w-4 h-4" />}
        </button>
      </div>
      <TaskFinder />
      <nav id="main-nav" aria-label={t('app.mainNav')} className="flex-1 p-2 space-y-1 overflow-y-auto">
        {NAV_KEYS.map(item => {
          const Icon = item.icon;
          const name = t(item.key);
          const isActive = item.path === '/'
            ? location.pathname === '/'
            : location.pathname.startsWith(item.path);
          return (
            <Link
              key={item.path}
              to={item.path}
              aria-current={isActive ? 'page' : undefined}
              aria-label={name}
              title={name}
              data-section={item.path === '/skills' || item.path === '/settings' ? 'start' : undefined}
              className={`relative flex items-center gap-3 px-3 py-2 rounded-lg text-sm nav-item cursor-pointer ${
                isActive
                  ? 'bg-brand/10 text-brand font-medium'
                  : 'text-fg-secondary hover:bg-bg-raise hover:text-fg-primary'
              }`}
            >
              <Icon className="w-[18px] h-[18px] shrink-0" />
              <span className="expanded-only">{name}</span>
              {item.path === '/tasks' && runningTasks > 0 && <span className="task-count" title={t('app.wsHint')}>{runningTasks}</span>}
            </Link>
          );
        })}
      </nav>
      <div className="nav-footer px-3 py-3 space-y-1">
        <div className="flex items-center gap-1"><ThemeQuickToggle /><LangQuickToggle /></div>
        <div className="expanded-only px-2 py-1 text-xs">
          <ConnectionDot state={wsConnected ? 'connected' : 'disconnected'}
            label={wsConnected ? t('app.ws.connected') : t('app.ws.disconnected')} />
        </div>
        {!rail && <div className="expanded-only"><ModelFooter showModel={!chat} /></div>}
      </div>
    </aside>
  );
}

export default function App() {
  return <BrowserRouter><Layout /></BrowserRouter>;
}

export function Layout() {
  const { t } = useI18n();
  const chat = useLocation().pathname === '/chat';
  const [keepChat, setKeepChat] = useState(false);
  const stream = useGlobalStream();
  return (
    <div className="flex min-h-dvh bg-bg-base text-fg-primary">
      <Sidebar {...stream} />
      {/* 对话页自己一屏高、内部各自滚动：主区域在对话页上不可滚动，页面整体永远不会被滚走 */}
      <main className={`flex-1 min-w-0 h-dvh ${chat ? 'overflow-hidden' : 'overflow-auto'}`}>
        <ErrorBoundary>
          <Suspense fallback={<div role="status" className="p-16 text-sm text-fg-muted">{t('app.loading')}</div>}>
            {(chat || keepChat) && <div hidden={!chat}><ChatPage visible={chat} onRetain={setKeepChat} /></div>}
            {!chat && <Routes>
              <Route path="/" element={<DashboardPage />} />
              <Route path="/tasks" element={<TasksPage revision={stream.revision} />} />
              <Route path="/tasks/:taskId" element={<TaskDetailPage />} />
              <Route path="/skills" element={<SkillsPage />} />
              <Route path="/skill-builder" element={<SkillBuilderPage />} />
              <Route path="/skill-builder/:sessionId" element={<SkillBuilderPage />} />
              <Route path="/workflows" element={<WorkflowPage />} />
              <Route path="/approvals" element={<ApprovalsPage />} />
              <Route path="/connectors" element={<ConnectorsPage />} />
              <Route path="/hooks" element={<HooksPage />} />
              <Route path="/time-travel" element={<TimeTravelPage />} />
              <Route path="/settings" element={<SettingsPage />} />
              <Route path="*" element={
                <div className="flex items-center justify-center h-full">
                  <div className="text-center">
                    <h2 className="text-lg font-heading text-fg-primary mb-1">{t('app.notFound.title')}</h2>
                    <p className="text-xs text-fg-muted">{t('app.notFound.desc')}</p>
                  </div>
                </div>
              } />
            </Routes>}
          </Suspense>
        </ErrorBoundary>
      </main>
    </div>
  );
}

function ModelFooter({ showModel }: { showModel: boolean }) {
  const { t } = useI18n();
  const [version, setVersion] = useState('…');
  useEffect(() => { api.health().then(h => setVersion(h.version)).catch(() => {}); }, []);
  return (
    <div className="px-2 text-xs text-fg-muted space-y-1.5">
      <div>CORAL v{version}</div>
      {showModel && <div className="flex items-center gap-1.5">
        <span className="shrink-0">{t('app.model.label')}</span>
        <ModelPicker />
      </div>}
    </div>
  );
}
