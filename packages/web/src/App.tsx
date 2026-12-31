import { BrowserRouter, Navigate, Routes, Route, useLocation } from 'react-router-dom';
import { lazy, Suspense } from 'react';
import { useGlobalStream } from './hooks/useGlobalStream';
import { useFollowUp } from './hooks/useFollowUp';
import { ErrorBoundary } from './components/ErrorBoundary';
import { useI18n } from './i18n';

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
const FollowPage = lazy(() => import('./pages/FollowPage'));

export default function App() {
  return <BrowserRouter><Layout /></BrowserRouter>;
}

export function Layout() {
  const { t } = useI18n();
  const { pathname } = useLocation();
  const stream = useGlobalStream();
  const follow = useFollowUp(pathname === '/follow', stream.revision);
  const loading = <div role="status" className="p-16 text-sm text-fg-muted">{t('app.loading')}</div>;
  if (pathname === '/') return <Navigate to="/chat?new=1" replace />;
  return (
    <ErrorBoundary>
      <Suspense fallback={loading}>
        <ChatPage visible={pathname === '/chat'} revision={stream.revision}
          attention={follow.attention} connectedGlobal={stream.wsConnected}>
          <ErrorBoundary>
            <Suspense fallback={loading}>
              <Routes>
                <Route path="/follow" element={<FollowPage {...follow} />} />
                <Route path="/dashboard" element={<DashboardPage />} />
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
              </Routes>
            </Suspense>
          </ErrorBoundary>
        </ChatPage>
      </Suspense>
    </ErrorBoundary>
  );
}
