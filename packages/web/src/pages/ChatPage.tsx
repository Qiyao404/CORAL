import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import {
  X, ArrowUp, FolderOpen, CheckCircle2, XCircle, Loader2, ChevronDown, ChevronRight,
  Pause, Wrench, ShieldAlert, ListTodo, Plus, Type, Trash2,
  Search, ListFilter, AtSign, Slash, Pin, PinOff, ChevronsDownUp,
  NotebookText, Copy, List, SlidersHorizontal, GitBranch, Database, Coins, FileText, Download, Wand2, Zap, Inbox, HelpCircle, PenLine, ShieldCheck, Square,
} from 'lucide-react';
import { DeliveryFiles, deliveredText } from '../components/DeliveryFiles';
import { AssistantDialog } from '../components/AssistantDialog';
import { AssistantNav } from '../components/AssistantNav';
import { ComposerChoices, findChoices, useComposerChoices } from '../components/ComposerChoices';
import { ReuseActions } from '../components/ReuseActions';
import { ReviewCard } from '../components/ReviewCard';
import { EvidencePreview } from '../components/EvidencePreview';
import { collectionActivity, groupCollections, readStoredSessionPrefs, writeSessionPrefs, togglePinned, setCollapsed as setSessionCollapsed, AUTO_COLLAPSE_CHOICES, type SessionPrefs } from './session-groups';
import { api } from '../api/client';
import { Button, Select, Input, Fold } from '../components/ui';
import { describeAction, ExecutionLogView } from '../components/ExecutionLog';
import { Markdown } from '../components/Markdown';
import { ModelPicker } from '../components/ModelPicker';
import { RunModelSwitch } from '../components/RunModelSwitch';
import { AnswerModePicker, type AnswerMode } from '../components/AnswerModePicker';
import { PaneHandle, ReplyActions } from '../components/ChatControls';
import { useSessionIndex } from '../hooks/useSessionIndex';
import { ConversationScroll, ProgressNote, PromptBubble } from '../components/ChatTurns';
import {
  useRunStream, deriveRunView, deriveThinking, deriveRateLimitNotice, deriveCostUsage, deriveUndeliveredInputs, deriveMidRunInputs, deriveEvolutionNotes, formatCostUsd, appendReasoning, classifyRunError,
  FETCH_FAILURE_WARN_AT, type RateLimitNotice, type ReasoningLive, type RunEventItem,
} from '../hooks/useRunStream';
import { newClientId, useRunSubmit } from '../hooks/useRunSubmit';
import { pickAutoSession, promptText, sessionForNewMessage } from '../hooks/session-select';
import { useI18n } from '../i18n';

/**
 * M1-8：Chat 页升级 — 真 agent 会话。
 *  · 提交 → POST /api/runs（带 sessionId / workspaceId）→ 事件流内联直播
 *  · 工具调用卡片（输入/结果可展开）、todo checklist、审批 diff 卡片
 *  · 左侧：历史会话（runs 按 sessionId 分组）
 */

interface SessionItem {
  title?: string;
  count?: number;
  sessionId: string | null;
  /** 自动化会话（评测 / 基准）：由服务端标记，打开页面时不自动选中 */
  automation?: boolean;
  runs: Array<{ id: string; workspaceId?: string | null; goal: string; status: string; createdAt: string; parentId?: string | null }>;
}

function groupSessions(index: ReturnType<typeof useSessionIndex>['index']) {
  const allRuns = index.items;
  const bySession = new Map<string, SessionItem>();
  const runSession = new Map<string, string | null>(allRuns.map(r => [r.id, r.session_id]));
  for (const run of allRuns) {
    const key = run.session_id ?? '(未分组)';
    if (!bySession.has(key)) bySession.set(key, { sessionId: run.session_id, runs: [], ...index.sessions[key], automation: Boolean(run.automation_session) });
    bySession.get(key)!.runs.push({ id: run.id, workspaceId: run.workspace_id, goal: run.goal, status: run.status, createdAt: run.created_at, parentId: run.parent_run_id });
  }
  // 血缘求根：会话内任一 run 的 parent 指向别的会话 → 根 = 那个会话的根
  const rootOf = (sid: string | null, seen = new Set<string>()): string => {
    const key = sid ?? '(未分组)';
    if (!sid || seen.has(key)) return key;
    seen.add(key);
    const s = bySession.get(key);
    const forkRun = s?.runs.find(r => r.parentId && runSession.get(r.parentId) !== sid);
    if (forkRun) {
      const ps = runSession.get(forkRun.parentId!);
      if (ps && ps !== sid) return rootOf(ps, seen);
    }
    return key;
  };
  const byRoot = new Map<string, SessionItem[]>();
  for (const [sid, s] of bySession) {
    const root = rootOf(sid);
    if (!byRoot.has(root)) byRoot.set(root, []);
    byRoot.get(root)!.push(s);
  }
  const cols = [...byRoot].map(([root, sessions]) => {
    // 组内以源对话为首，组间按最近活动排序。追加新一轮不应改变组的身份。
    sessions.sort((a, b) => a.sessionId === root ? -1 : b.sessionId === root ? 1
      : (a.runs.at(-1)?.createdAt ?? '').localeCompare(b.runs.at(-1)?.createdAt ?? ''));
    const topic = sessions[0].title || sessions[0].runs.at(-1)?.goal || '';
    return { root, sessions, topic, activity: collectionActivity({ root, sessions }) };
  }).sort((a, b) => b.activity.lastAt.localeCompare(a.activity.lastAt));
  return { sessions: [...bySession.values()], collections: cols };
}

interface Branch {
  parent_run_id?: string | null;
  fork_from_seq?: number | null;
  parentSession?: string;
  inherited?: string[];
}

function BranchSource({ run }: { run?: Branch }) {
  const { t } = useI18n();
  if (!run?.parent_run_id || run.fork_from_seq == null) return null;
  const to = '/chat?' + new URLSearchParams({ ...(run.parentSession && { session: run.parentSession }), run: run.parent_run_id });
  return (
    <div className="flex flex-wrap gap-x-4 gap-y-2 items-start text-xs text-fg-muted">
      <Link to={to} className="inline-flex items-center gap-1.5 hover:text-brand">
        <GitBranch className="w-3.5 h-3.5" />{t('chat.branchLine', { seq: run.fork_from_seq })}
      </Link>
      {!!run.inherited?.length && <details className="min-w-0 flex-1">
        <summary className="cursor-pointer hover:text-brand">{t('chat.inheritedReadonly')}</summary>
        {run.inherited.map((text, i) => <p key={i} className="mt-2 leading-relaxed break-words">{text}</p>)}
      </details>}
    </div>
  );
}

interface Workspace {
  id: string;
  name: string;
  permission: string;
}

interface Draft {
  text: string;
  skill?: string;
  sendError?: string;
  retrySession?: string;
  retry?: ChatMessageDraft;
  files: string[];
  workspaceId?: string;
}

interface ChatMessageDraft {
  text: string;
  runId: string | null;
  request: Parameters<typeof api.createRun>[0] & { sessionId: string };
  attachments: string[];
}

// 当前会话复用已有事件流，切换后继续监听原任务。
function WaitForRun({ runId, visibleEvents, onFinish }: {
  runId: string;
  visibleEvents?: RunEventItem[];
  onFinish: () => void;
}) {
  const background = useRunStream(visibleEvents ? undefined : runId);
  const events = visibleEvents ?? background.events;
  const sent = useRef(false);
  useEffect(() => {
    if (!sent.current && events.some(e => e.runId === runId && e.type === 'run.completed')
      && deriveRunView(events).endReason === 'final_answer') {
      sent.current = true;
      onFinish();
    }
  }, [events, runId, onFinish]);
  return null;
}

export default function ChatPage({ visible = true, revision, attention, connectedGlobal, children }: {
  visible?: boolean; revision?: number; attention?: number; connectedGlobal?: boolean; children?: ReactNode;
}) {
  const navigate = useNavigate();
  const { t, lang } = useI18n();
  const [params] = useSearchParams();
  const { key: locationKey } = useLocation();
  const composer = useRef<HTMLTextAreaElement>(null);
  const filePicker = useRef<HTMLInputElement>(null);
  const focusComposer = () => requestAnimationFrame(() => composer.current?.focus({ preventScroll: true }));
  const [submitting, setSubmitting] = useState(false);
  const submitRun = useRunSubmit(api.createRun);
  const [collapsed, setCollapsed] = useState(false);
  const [search, setSearch] = useState('');
  const [recentOpen, setRecentOpen] = useState(true);
  const runParam = visible ? params.get('run') : null;
  const selectedRun = runParam && /^[\w-]+$/.test(runParam) ? runParam : null;
  const standalone = !params.has('session') && !params.has('new') ? selectedRun : null;
  const [activeRunId, setActiveRunId] = useState<string | null>(standalone);
  const [currentSessionId, setCurrentSessionId] = useState<string | null>(() =>
    !visible ? null : params.has('new') ? 'sess_' + newClientId() : params.get('session'));
  const selection = useRef({ sessionId: currentSessionId, runId: activeRunId, visible });
  selection.current = { sessionId: currentSessionId, runId: activeRunId, visible };
  const { index, refresh: loadSessions, error: historyFailed, more, hasMore, loading: loadingSessions } = useSessionIndex();
  const { supportsFollowUp } = index;
  const { sessions, collections } = useMemo(() => groupSessions(index), [index]);
  const [needsSetup, setNeedsSetup] = useState(false);
  const [uploadChoice, setUploadChoice] = useState<File[]>([]);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [wsModal, setWsModal] = useState<{ open: boolean; name: string; dir: string; permission: string; error: string }>({ open: false, name: '', dir: '', permission: 'ask', error: '' });
  // 附件暂存（staging）语义：uploadedFiles 只代表"将随下一条消息发送"的文件 —
  // 发送成功即消耗并转移到对应消息上（runAttachments 供线程展示），不再跨轮累积注入。
  const [runAttachments, setRunAttachments] = useState<Record<string, string[]>>({});
  // 上下文用量（用量指示器）
  const [ctxUsage, setCtxUsage] = useState<{ contextChars: number; contextMax: number; messageCount: number; sessionContext: { fileCount: number; keyPointCount: number; totalChars: number } | null } | null>(null);
  // 首屏只取近期问答。搜索定位的旧轮不计入分页偏移。
  const [turnCount, setTurnCount] = useState(0);
  const [earlier, setEarlier] = useState<'idle' | 'loading' | 'failed'>('idle');
  const [sessionRuns, setSessionRuns] = useState<Array<Branch & {
    id: string; goal: string; older?: boolean; workspace_id?: string | null;
    automation_session?: boolean; final_content?: string | null; end_reason?: string | null; status: string; created_at: string;
  }>>([]);

  const session = sessions.find(s => s.sessionId === currentSessionId);
  const activeRun = sessionRuns.find(r => r.id === activeRunId);
  const activeSummary = session?.runs.find(r => r.id === activeRunId);
  const automation = session?.automation ?? activeRun?.automation_session ?? false;
  const [reasoning, setReasoning] = useState<ReasoningLive | null>(null);
  const onTransient = useCallback((ev: any) => {
    if (ev?.type === 'loop.reasoning') setReasoning(cur => appendReasoning(cur, ev));
  }, []);
  const { events: rawEvents, connected, deltas, snapshot, loadError, reload } = useRunStream(activeRunId ?? undefined, onTransient);
  const sourceWorkspace = activeRun?.workspace_id !== undefined ? activeRun.workspace_id
    : activeSummary?.workspaceId !== undefined ? activeSummary.workspaceId : snapshot?.workspace_id;
  // 草稿只驻留在当前页面。异步操作通过创建请求时的会话键更新，切走也不会写进别的对话。
  const [drafts, setDrafts] = useState(() => {
    const initial = new Map<string | null, Draft>();
    const skill = params.get('skill');
    if (params.has('new') && skill) initial.set(currentSessionId, { text: '', files: [], skill });
    return initial;
  });
  const draft = drafts.get(currentSessionId);
  const goal = draft?.text ?? '';
  const uploadedFiles = draft?.files ?? [];
  const [defaultWorkspace] = useState(() => localStorage.getItem('coral.workspaceId') ?? '');
  const [autoFiles, setAutoFiles] = useState(false);
  const [workspacesReady, setWorkspacesReady] = useState(false);
  const requestedWorkspace = draft?.workspaceId ?? (sourceWorkspace === undefined ? defaultWorkspace : sourceWorkspace ?? '');
  const workspaceId = workspacesReady && !workspaces.some(w => w.id === requestedWorkspace) ? '' : requestedWorkspace;
  const updateDraft = (edit: (d: Draft) => Draft, sid = currentSessionId) => setDrafts(prev => {
    const next = new Map(prev);
    next.set(sid, edit(prev.get(sid) ?? { text: '', files: [] }));
    return next;
  });
  const setGoal = (text: string) => updateDraft(d => ({ ...d, text, skill: undefined, sendError: undefined, retry: undefined }));
  const setWorkspaceId = (id: string) => {
    updateDraft(d => ({ ...d, workspaceId: id, sendError: undefined, retry: undefined }));
    if (id) localStorage.setItem('coral.workspaceId', id);
    else localStorage.removeItem('coral.workspaceId');
  };
  useLayoutEffect(() => {
    const el = composer.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = el.scrollHeight + 'px';
  }, [goal, visible, activeRunId]);

  const { commands, skills } = useComposerChoices(visible);
  const [slashIndex, setSlashIndex] = useState(0);
  const [slashDismissed, setSlashDismissed] = useState(false);
  const [commandPicker, setCommandPicker] = useState(false);
  const slashQuery = commandPicker ? '' : /^\/[^\s/]*$/.test(goal) ? goal.slice(1).toLowerCase() : null;
  const slashMatches = useMemo(() => slashQuery === null || slashDismissed ? []
    : findChoices([...commands, ...skills], slashQuery, t), [slashQuery, commands, skills, slashDismissed, t]);
  const slashOpen = slashMatches.length > 0;
  const highlighted = Math.min(slashIndex, slashMatches.length - 1);
  useEffect(() => { setSlashIndex(0); }, [slashQuery]);
  const pickSlash = (choice: typeof slashMatches[number]) => {
    const prefix = choice.command ? `/${choice.name} ` : t('chat.skillPrompt', { skill: choice.name });
    setGoal(prefix + (commandPicker ? goal : ''));
    setCommandPicker(false);
    setSlashDismissed(false);
    focusComposer();
  };
  useEffect(() => {
    if (visible && draft?.skill && skills.some(s => s.name === draft.skill)) {
      setGoal(t('chat.skillPrompt', { skill: draft.skill }));
      focusComposer();
    }
  }, [visible, draft?.skill, skills]);

  // @ 文件引用：输入出现 "@词"（未空格）时弹工作区文件选择器
  const [wsFiles, setWsFiles] = useState<Array<{ name: string; rel: string; size: number }>>([]);
  const [atIndex, setAtIndex] = useState(0);
  const [atDismissed, setAtDismissed] = useState(false);
  useEffect(() => {
    setWsFiles([]);
    if (!workspaceId) return;
    let cancelled = false;
    api.workspaceFiles(workspaceId).then(d => { if (!cancelled) setWsFiles(d.items ?? []); }).catch(() => {});
    return () => { cancelled = true; };
  }, [workspaceId]);
  // 光标前最后一个 @ 触发词（@ 之后到光标/空格为止）
  const atQuery = useMemo(() => {
    if (atDismissed || wsFiles.length === 0 || !workspaceId) return null;
    const m = goal.match(/(?<![\w.])@([^\s@]{0,60})$/);
    return m ? m[1].toLowerCase() : null;
  }, [goal, wsFiles, atDismissed, workspaceId]);
  const atMatches = useMemo(() => {
    if (atQuery === null) return [];
    const q = atQuery;
    return wsFiles.filter(f => !q || f.rel.toLowerCase().includes(q) || f.name.toLowerCase().includes(q));
  }, [atQuery, wsFiles]);
  const atOpen = atMatches.length > 0 && atQuery !== null;
  const fileIndex = Math.min(atIndex, atMatches.length - 1);
  const choicesAnchor = useRef<HTMLDivElement>(null);
  useEffect(() => { setAtIndex(0); }, [atQuery]);
  useLayoutEffect(() => {
    const anchor = choicesAnchor.current;
    if (!anchor || !(atOpen || slashOpen)) return;
    const fit = () => {
      const space = anchor.getBoundingClientRect().top - 24;
      anchor.style.setProperty('--choice-height', Math.max(80, space) + 'px');
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(anchor);
    window.addEventListener('resize', fit);
    return () => { observer.disconnect(); window.removeEventListener('resize', fit); };
  }, [atOpen, slashOpen, visible]);
  useEffect(() => {
    if (atOpen) document.getElementById('file-choice-' + fileIndex)?.scrollIntoView?.({ block: 'nearest' });
  }, [atOpen, fileIndex]);
  const pickAt = (rel: string) => {
    const token = /[\s@，。,]/.test(rel) ? JSON.stringify(rel) : rel;
    setGoal(goal.replace(/@([^\s@]*)$/, () => `@${token} `));
    setAtDismissed(false);
    focusComposer();
  };

  // 提示词优化（✨）：把草稿交给模型改写，弹层预览，采用则替换草稿
  const [optimizer, setOptimizer] = useState<{ loading: boolean; original?: string; optimized?: string; error?: string } | null>(null);
  const runOptimize = async () => {
    const text = goal.trim();
    if (!text) { setOptimizer({ loading: false, error: t('chat.optimizeEmptyDraft') }); return; }
    const request = { loading: true, original: text };
    setOptimizer(request);
    try {
      const d = await api.optimizePrompt(text);
      setOptimizer(prev => prev === request ? { loading: false, original: text, optimized: d.optimized } : prev);
    } catch (err: any) {
      setOptimizer(prev => prev === request ? { loading: false, error: err?.message ?? t('chat.optimizeFailed') } : prev);
    }
  };

  const events = useMemo(() => rawEvents.filter(e => e.runId === activeRunId), [rawEvents, activeRunId]);
  const unreadable = loadError && !events.length;
  const view = useMemo(() => deriveRunView(events, snapshot ?? (unreadable ? activeRun : undefined)), [events, snapshot, unreadable, activeRun]);
  // 模型调用是否在途（"模型思考中 · N 秒"的依据）：只看主循环的最后一条事件
  const thinking = useMemo(() => deriveThinking(events, view.runStatus), [events, view.runStatus]);
  // 模型限流（2026-12-23）：主循环正卡在 429 重试上时，说明"在等什么、还要等多久"
  const rateLimit = useMemo(() => deriveRateLimitNotice(events, view.runStatus), [events, view.runStatus]);
  useEffect(() => {
    if (!activeRunId || view.runStatus) setReasoning(null);
  }, [activeRunId, view.runStatus]);

  // 主循环每步开始时记录的是上一步的累计数，最后一步结束后以结算事件为准。
  const tokenUsage = useMemo(() => {
    const main = events.filter(e => (e.agentId ?? 'main') === 'main');
    const step = main.filter(e => e.type === 'loop.step_started').at(-1)?.payload;
    const total = main.filter(e => e.type === 'run.usage').at(-1)?.payload ?? step;
    if (!total) return null;
    const used = (total.tokensIn ?? 0) + (total.tokensOut ?? 0);
    const budget = step?.tokenBudget ?? 0;
    return { used, budget, percent: budget > 0 ? Math.round(used * 100 / budget) : 0 };
  }, [events]);

  // 估算费用（2026-12-23）：任务收尾后按 run.usage 里的数显示；没填单价就写"未设单价"
  const cost = useMemo(() => deriveCostUsage(events, view.runStatus), [events, view.runStatus]);

  // 产物清单（"本次生成文件"chips）：历史轮次走 API，活跃 run 从事件流实时派生
  const [artifactsByRun, setArtifactsByRun] = useState<Record<string, Array<{ name: string; rel: string; action?: string }>>>({});
  const liveArtifacts = useMemo(() => {
    if (!activeRunId) return {};
    const seen = new Set<string>();
    const list: Array<{ name: string; rel: string; action?: string }> = [];
    for (const e of events) {
      if (e.type !== 'artifact') continue;
      const rel = String(e.payload?.rel ?? e.payload?.path ?? '').split('\\').join('/');
      if (!rel || seen.has(rel)) continue;
      seen.add(rel);
      list.push({ name: String(e.payload?.name ?? rel.split('/').pop()), rel, action: e.payload?.action });
    }
    return list.length > 0 ? { [activeRunId]: list } : {};
  }, [events, activeRunId]);
  const allArtifacts = { ...artifactsByRun, ...liveArtifacts };

  // 右侧预览抽屉
  const [preview, setPreview] = useState<{ open: boolean; loading?: boolean; name?: string; kind?: string; content?: string; rawUrl?: string; note?: string; error?: string } | null>(null);
  const openPreview = async (rel: string, source?: string | null, runId?: string) => {
    const name = rel.split('/').pop();
    if (!source && !runId) { setPreview({ open: true, name, error: t('chat.previewNoWorkspace') }); return; }
    const request = { open: true, loading: true, name };
    setPreview(request);
    try {
      const d = runId ? await api.previewAnswer(runId) : await api.previewFile(source!, rel);
      setPreview(prev => prev === request ? { open: true, name: d.name ?? name, kind: d.kind, content: d.content, rawUrl: d.rawUrl, note: d.truncated ? t('chat.previewHead') : d.note } : prev);
    } catch (err: any) {
      setPreview(prev => prev === request ? { open: true, name, error: err?.message ?? t('chat.previewFailed') } : prev);
    }
  };

  const delivery = (id: string, source?: string | null) => <DeliveryFiles items={allArtifacts[id]} runId={id}
    source={source} workspace={workspaces.find(w => w.id === source)?.name} preview={openPreview} />;
  const previewDownload = preview?.rawUrl?.endsWith('/download') ? preview.rawUrl
    : preview?.rawUrl && preview.rawUrl + (preview.rawUrl.includes('?') ? '&' : '?') + 'download=1';

  const streamingText = useMemo(() => {
    const reported = new Set(events.filter(e => e.type === 'loop.progress_report').map(e => e.payload.step));
    const steps = new Map<number, string>();
    for (const e of deltas) {
      const { step, delta } = e.payload;
      if (e.runId !== activeRunId || reported.has(step)) continue;
      steps.set(step, (steps.get(step) ?? '') + (delta ?? ''));
    }
    return [...steps.values()].map(s => s.split(/<｜|<</, 1)[0]).join('\n\n');
  }, [deltas, events, activeRunId]);
  const [uploading, setUploading] = useState(false);
  // 终态事件仅带预览，历史全文来自初次详情，实时结束后由下方会话刷新补全。
  const fullFinal = snapshot?.final_content || activeRun?.final_content || null;

  const handleCreateWorkspace = async () => {
    setWsModal(m => ({ ...m, error: '' }));
    try {
      const ws = await api.createWorkspace({ name: wsModal.name, dir: wsModal.dir, permission: wsModal.permission });
      setWsModal({ open: false, name: '', dir: '', permission: 'ask', error: '' });
      await loadWorkspaces();
      setWorkspaceId(ws.id);
      if (uploadChoice.length) void handleUpload(uploadChoice, ws.id);
    } catch (err: any) {
      setWsModal(m => ({ ...m, error: err.message }));
    }
  };

  const changePermission = async (perm: string) => {
    if (!workspaceId) return;
    try {
      await api.updateWorkspace(workspaceId, { permission: perm });
      await loadWorkspaces();
    } catch (err: any) { alert(t('chat.permissionChangeFailed', { message: err.message })); }
  };

  const [dragging, setDragging] = useState(false);
  const handleUpload = async (files: File[], target = workspaceId) => {
    if (uploading || !files.length) return;
    if (!target || workspaces.find(w => w.id === target)?.permission === 'readonly') {
      if (workspaceLocked) setInjectNote(t('chat.workspaceLock'));
      else setUploadChoice(files);
      return;
    }
    setUploadChoice([]);
    setUploading(true);
    setPending(null);
    const errors: string[] = [];
    try {
      for (const file of files) {
        if (file.size > 1024 * 1024) { errors.push(file.name + ' · ' + t('chat.uploadFileTooLarge')); continue; }
        try {
          // 按原字节上传，保留文档、非 UTF-8 文本以及字节序标记。
          const bytes = new Uint8Array(await file.arrayBuffer());
          let data = '';
          for (let i = 0; i < bytes.length; i += 0x8000) data += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
          await api.uploadWorkspaceFile(target, file.name, btoa(data), 'base64');
          updateDraft(d => ({ ...d, workspaceId: target, retry: undefined, files: [...new Set([...d.files, file.name])] }));
          if (selection.current.sessionId === currentSessionId) {
            setWsFiles(prev => [...prev.filter(f => f.rel !== file.name), { name: file.name, rel: file.name, size: file.size }]);
          }
        } catch (err: any) { errors.push(file.name + ' · ' + err.message); }
      }
      if (selection.current.sessionId === currentSessionId) {
        setInjectNote(errors.length ? t('chat.uploadFailed', { message: errors.join(' / ') }) : null);
        focusComposer();
      }
    } finally { setUploading(false); }
  };

  const [expandedSets, setExpandedSets] = useState<Set<string>>(new Set()); // 对话集折叠状态
  // 会话分组与固定（2026-12-25）：偏好存在浏览器本地；本地存储不可用时这次打开期间照样生效
  const [sessionPrefs, setSessionPrefs] = useState<SessionPrefs>(() => readStoredSessionPrefs());
  const [showCollapsed, setShowCollapsed] = useState(false);
  const updateSessionPrefs = (next: SessionPrefs) => {
    setSessionPrefs(next);
    try { writeSessionPrefs(next); } catch { /* 本地存储不可用（隐私模式等） */ }
  };
  const threadSeq = useRef(0);
  const [threadFailed, setThreadFailed] = useState(false);

  const workspaceSeq = useRef(0);
  const loadWorkspaces = useCallback(async () => {
    const id = ++workspaceSeq.current;
    try {
      const res = await api.listWorkspaces();
      if (id !== workspaceSeq.current) return;
      const items = res.items ?? [];
      setWorkspaces(items);
      setAutoFiles(res.autoApproveFiles === true);
      setWorkspacesReady(true);
    } catch { /* 静默 */ }
  }, []);

  useEffect(() => {
    void loadSessions();
    if (!visible) return;
    void loadWorkspaces();
    window.addEventListener('focus', loadWorkspaces);
    return () => window.removeEventListener('focus', loadWorkspaces);
  }, [loadSessions, loadWorkspaces, visible, revision]);

  const [targetUnavailable, setTargetUnavailable] = useState(false);
  const target = visible && params.get('session') === currentSessionId ? selectedRun : null;
  const loadSessionThread = useCallback(async (sid: string | null, offset = 0) => {
    const seq = ++threadSeq.current;
    setEarlier(offset ? 'loading' : 'idle');
    if (!offset) {
      setThreadFailed(false);
      setTargetUnavailable(false);
    }
    if (!sid) { setSessionRuns([]); setTurnCount(0); return; }
    try {
      const res = await api.listRuns({ sessionId: sid, mode: 'free', limit: 24, offset });
      const rows = (res.items ?? []).filter((r: any) => r.mode !== 'graph');
      // 搜索可命中最近一页之前的任务。只补目标轮，并核对归属，保持订阅最新轮。
      let missing = false;
      let older: string | undefined;
      if (!offset && target && !rows.some((r: any) => r.id === target)) {
        const detail = await api.getRun(target).catch(() => null);
        const r = detail?.run;
        if (r && r.id === target && r.session_id === sid && r.mode === 'free') {
          rows.push(r);
          older = r.id;
        } else missing = true;
      }
      const items = rows
        .map((r: any) => ({ id: r.id, goal: promptText(r.goal), older: r.id === older, workspace_id: r.workspace_id, automation_session: r.automation_session, final_content: r.final_content, end_reason: r.end_reason, status: r.status, created_at: r.created_at, parent_run_id: r.parent_run_id, fork_from_seq: r.fork_from_seq }))
        .reverse();
      // 将来源与提问分开，编辑只会带入这一轮的新要求。
      const enriched = await Promise.all(items.map(async (r: any) => {
        if (!r.parent_run_id || r.fork_from_seq == null) return r;
        let cp: any = null;
        for (let attempt = 0; attempt < 3 && !cp; attempt++) {
          try { cp = await api.getRunCheckpoints(r.parent_run_id); }
          catch { await new Promise(res => setTimeout(res, 300 * (attempt + 1))); }
        }
        if (cp?.source && cp.source.id !== r.parent_run_id) return r;
        const step = cp?.items?.find((c: any) => c.seq === r.fork_from_seq);
        const inherited: string[] = [];
        for (const m of step?.preview ?? []) {
          if (m.role === 'user' && m.contentPreview && !m.contentPreview.startsWith('[system]')) inherited.push(m.contentPreview);
        }
        return { ...r, parentSession: cp?.source?.session_id, inherited };
      }));
      // Fix3：保留已有 inherited（防止 view.runStatus 触发的重载覆盖掉之前加载的继承气泡）
      if (seq !== threadSeq.current || selection.current.sessionId !== sid) return;
      setEarlier('idle');
      setTurnCount(res.total ?? 0);
      if (!offset) setTargetUnavailable(missing);
      setSessionRuns(prev => {
        const next = new Map(prev.map(r => [r.id, r]));
        if (!offset) {
          // 刷新近况时，保留读者向前翻出的记录，不保留上个搜索目标。
          const first = enriched.find(r => !r.older);
          for (const r of prev) {
            if (r.older || !first || r.created_at >= first.created_at) next.delete(r.id);
          }
        }
        for (const item of enriched) {
          if (item.older && next.has(item.id)) continue;
          const old = prev.find(p => p.id === item.id);
          next.set(item.id, item.inherited?.length || !old?.inherited?.length ? item : { ...item, inherited: old.inherited, parentSession: old.parentSession });
        }
        return [...next.values()].sort((a, b) => (a.created_at || '').localeCompare(b.created_at || ''));
      });
      if (offset) return;

      // 自动订阅正在运行的 run（评测等外部创建的 run 不经 submit 流程，没有 activeRunId——
      // 用户点开会话后应自动看到实时过程，不需要手动刷新）
      const running = items.find((r: any) => r.status === 'running' || r.status === 'waiting_human');
      const current = running ?? items.at(-1);
      if (current && !selection.current.runId) setActiveRunId(current.id);
    } catch {
      if (seq !== threadSeq.current || selection.current.sessionId !== sid) return;
      if (offset) setEarlier('failed');
      else setThreadFailed(true);
    }
  }, [target]);

  useEffect(() => { loadSessionThread(currentSessionId); }, [currentSessionId, loadSessionThread]);

  // 产物清单：会话切换/线程刷新（新 run 完成）时拉取
  useEffect(() => {
    if (!currentSessionId) { setArtifactsByRun({}); return; }
    let cancelled = false;
    api.sessionArtifacts(currentSessionId).then(d => {
      if (cancelled) return;
      setArtifactsByRun(d.byRun ?? {});
      if (d.filesByRun) setRunAttachments(prev => ({ ...prev, ...d.filesByRun }));
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [currentSessionId, sessionRuns.length]);

  // 上下文用量：会话切换/终态后刷新
  useEffect(() => {
    if (!currentSessionId) { setCtxUsage(null); return; }
    let cancelled = false;
    api.getSessionContextUsage(currentSessionId).then((d: any) => {
      if (!cancelled) setCtxUsage(d);
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [currentSessionId, view.runStatus]);

  // 活跃 run 终态后刷新线程（补上它的最终回答）
  useEffect(() => {
    if (view.runStatus && view.runStatus !== snapshot?.status) {
      loadSessionThread(currentSessionId);
      void loadSessions();
    }
  }, [view.runStatus, snapshot?.status, currentSessionId, loadSessionThread, loadSessions]);

  // 会话列表加载后，若无当前会话则选中最近的普通会话（保持续接）。
  // 评测 / 基准这类自动化会话不自动选中：在里面接着提问会把最近一道评测题的完整过程带进新任务；
  // 只有自动化会话时一个都不选，停在"新建任务"
  useEffect(() => {
    if (visible && !currentSessionId && !activeRunId) {
      const pick = pickAutoSession(sessions);
      if (pick?.sessionId) setCurrentSessionId(pick.sessionId);
    }
  }, [sessions, currentSessionId, activeRunId, visible]);


  // ── 验证判决卡（A2）：从事件流取 run.verified — 级别 + 逐行结果；失败行可人工采纳进 CHECKS.md ──
  const verifyVerdict = useMemo(() => {
    for (let i = events.length - 1; i >= 0; i--) {
      if (events[i].type === 'run.verified') return events[i].payload as any;
    }
    return null;
  }, [events]);
  const [showChecks, setShowChecks] = useState<boolean | null>(null);
  const checksOpen = showChecks ?? !verifyVerdict?.passed;
  const [promotedLines, setPromotedLines] = useState<Set<string>>(new Set());
  const promoteLine = async (line: string) => {
    if (!activeRunId) return;
    try {
      await api.promoteCheck(activeRunId, line);
      setPromotedLines(prev => new Set([...prev, line]));
    } catch (err: any) { alert(err.message); }
  };

  // ── 反问（ask_user）：从事件流派生待答问题，问题卡显示在输入框上方 ──────
  interface PendingQuestion {
    questionId: string;
    question: string;
    options: Array<{ label: string; description?: string; recommended?: boolean }>;
    allowMultiple: boolean;
  }
  const pendingQuestions = useMemo(() => {
    const byId = new Map<string, PendingQuestion>();
    for (const e of events) {
      const p: any = e.payload ?? {};
      if (e.type === 'question.asked' && p.questionId) {
        byId.set(p.questionId, { questionId: p.questionId, question: String(p.question ?? ''), options: Array.isArray(p.options) ? p.options : [], allowMultiple: Boolean(p.allowMultiple) });
      } else if (e.type === 'question.answered' && p.questionId) {
        byId.delete(p.questionId);
      }
    }
    return [...byId.values()];
  }, [events]);
  const [activeQIdx, setActiveQIdx] = useState(0);
  const [qDrafts, setQDrafts] = useState<Record<string, { selected: number[]; free: string }>>({});
  const activeQ = pendingQuestions[Math.min(activeQIdx, Math.max(0, pendingQuestions.length - 1))] ?? null;
  const activeQDraft = (activeQ && qDrafts[activeQ.questionId]) || { selected: [], free: '' };
  const submitAnswer = async () => {
    if (!activeRunId || !activeQ) return;
    const d = activeQDraft;
    if (!d.free.trim() && d.selected.length === 0) return;
    try {
      await api.answerRunQuestion(activeRunId, activeQ.questionId, {
        ...(d.free.trim() ? { free: d.free.trim() } : { choice: d.selected }),
      });
      setQDrafts(prev => { const n = { ...prev }; delete n[activeQ.questionId]; return n; });
      setActiveQIdx(0);
    } catch (err: any) {
      alert(err.message);
    }
  };

  // ── 运行中输入三态（立即补充 / 排队 / 正常发送）──────────────────────
  // run 执行中发送不再静默开并行第二个 run —— 弹选择条由用户定夺
  const [pending, setPending] = useState<ChatMessageDraft | null>(null);
  const [queue, setQueue] = useState<ChatMessageDraft[]>([]);
  const [injectNote, setInjectNote] = useState<string | null>(null);
  const [reportRequest, setReportRequest] = useState<{ previous?: string; sent: boolean } | null>(null);
  // 回答模式（2026-12-30）：默认详细；切到快速后，之后发出的任务带 answerMode: 'quick'。不写浏览器存储——重开页面回到详细，
  // 免得忘了自己切过、之后的问题都被答得很短
  const [answerMode, setAnswerMode] = useState<AnswerMode>('detailed');
  const pendingSend = pending && pending.runId === activeRunId && pending.request.sessionId === currentSessionId ? pending : null;
  const queuedFollowUp = queue.find(m => m.runId === activeRunId);
  const runExecuting = Boolean(activeRunId) && !view.runStatus && !unreadable;
  const unsent = [...drafts].filter(([, d]) => d.text.trim() || d.files.length);
  useEffect(() => {
    setOptimizer(null);
    setPending(null);
    setInjectNote(null);
    setReportRequest(null);
    setPreview(null);
    setUploadChoice([]);
    setPromotedLines(new Set());
    setShowChecks(null);
    setActiveQIdx(0);
    setCommandPicker(false);
    setSlashDismissed(false);
    setAtDismissed(false);
  }, [activeRunId, currentSessionId]);

  useEffect(() => {
    if (view.runStatus) setPending(null);
  }, [view.runStatus]);

  // 收下 / 送达的确认不再 5 秒就消失（用户反馈：中途补充成没成功看不出来）：常驻在输入框上方直到换任务；
  // 对话里另有常驻的"任务中途补充"气泡（MidRunInputs），按事件对账出送达状态

  const openThread = (sid: string | null, run: string | null, fromLink = false) => {
    if (sid !== currentSessionId) {
      setSessionRuns([]);
      setTurnCount(0);
      setArtifactsByRun({});
      setCtxUsage(null);
    }
    setCurrentSessionId(sid);
    setActiveRunId(run);
    if (!fromLink && selection.current.visible) {
      navigate(sid ? '/chat?' + new URLSearchParams({ session: sid }) : '/chat', { replace: true });
    }
  };

  const newWorkspace = () => setWsModal({ open: true, name: '', dir: '', permission: 'ask', error: '' });

  const newThread = (skill?: string) => {
    const sid = 'sess_' + newClientId();
    updateDraft(() => ({ text: '', files: [], workspaceId, skill }), sid);
    openThread(sid, null);
    focusComposer();
  };

  const lastRoute = useRef(locationKey);
  useLayoutEffect(() => {
    if (!visible || lastRoute.current === locationKey) return;
    lastRoute.current = locationKey;
    const sid = params.get('session');
    if (params.has('new')) newThread(params.get('skill') ?? undefined);
    else if (standalone) openThread(null, standalone, true);
    else if (sid && sid !== currentSessionId) openThread(sid, null, true);
  }, [visible, locationKey, params]);

  const prepareMessage = (rawText: string): ChatMessageDraft => {
    const sid = sessionForNewMessage(automation ? null : currentSessionId, sessions, () => draft?.retrySession ?? 'sess_' + newClientId());
    const text = rawText.trim();
    const files = new Set(uploadedFiles);
    for (const match of text.matchAll(/(?<![\w.])@(?:"([^"\r\n]+)"|([^\s@，。,]+))/g)) {
      const token = match[1] ?? match[2];
      const hit = wsFiles.find(f => f.rel === token || f.name === token)
        ?? wsFiles.find(f => f.rel.toLowerCase() === token.toLowerCase() || f.name.toLowerCase() === token.toLowerCase());
      if (hit) files.add(hit.rel);
    }
    return {
      text, runId: activeRunId, attachments: uploadedFiles,
      request: {
        goal: text, sessionId: sid, workspaceId: workspaceId || undefined, continueSession: true,
        ...(files.size ? { files: [...files] } : {}),
        ...(answerMode === 'quick' ? { answerMode: 'quick' as const } : {}),
      },
    };
  };

  const consumeDraft = (message: ChatMessageDraft) => {
    updateDraft(d => ({
      ...d, sendError: undefined, retrySession: undefined, retry: undefined, text: d.text.trim() === message.text ? '' : d.text,
      files: d.files.filter(f => !message.attachments.includes(f)),
    }));
  };

  const restoreQueued = (message: ChatMessageDraft) => {
    updateDraft(d => ({
      text: [message.text, d.text].filter(Boolean).join('\n'),
      files: [...new Set([...message.attachments, ...d.files])],
      workspaceId: message.request.workspaceId ?? '',
    }), message.request.sessionId);
  };

  const sendGoal = async (message: ChatMessageDraft, queued = false) => {
    const { request } = message;
    if (!queued) setSubmitting(true);
    try {
      const res = await submitRun(request, request.sessionId);
      const files = request.files;
      if (files?.length) setRunAttachments(prev => ({ ...prev, [res.runId]: files }));
      if (!queued) consumeDraft(message);
      if (selection.current.sessionId === (queued ? request.sessionId : currentSessionId)
          && selection.current.runId === message.runId) {
        openThread(request.sessionId, res.runId);
        if (!queued) focusComposer();
      }
      void loadSessions();
    } catch (err: any) {
      if (queued) restoreQueued(message);
      const reason = err instanceof TypeError ? t('chat.retryOriginal') : err.message || t('chat.retryOriginal');
      updateDraft(d => ({ ...d, retrySession: request.sessionId, sendError: reason, retry: message }),
        queued ? request.sessionId : currentSessionId);
    } finally {
      if (!queued) setSubmitting(false);
    }
  };

  const submit = (queueOnly = false) => {
    if (!goal.trim() || submitting || uploading || unreadable) return;
    if (!automation && view.runStatus === 'cancelled' && /^(继续|继续任务|继续执行|resume|continue(?: task)?)[。！!]?$/i.test(goal.trim()) && !uploadedFiles.length) {
      void continueRun(true);
      return;
    }
    const message = prepareMessage(goal);
    if (runExecuting && message.request.sessionId === currentSessionId) {
      if (queueOnly) enqueue(message);
      else setPending(message);
      return;
    }
    void sendGoal(message);
  };

  const chooseInject = async () => {
    if (!pendingSend?.runId || submitting) return;
    setSubmitting(true);
    setPending(null);
    try {
      const { goal: text, files } = pendingSend.request;
      const note = files?.length ? '\n\n' + t('chat.reference') + ' ' + JSON.stringify(files) : '';
      const r = await api.injectRunInput(pendingSend.runId, text + note);
      consumeDraft(pendingSend);
      if (selection.current.runId === pendingSend.runId) setInjectNote(t('chat.injectDone', { n: r.queued }));
    } catch (err: any) {
      if (selection.current.runId === pendingSend.runId) setInjectNote(t('chat.injectFailed', { message: err.message }));
    } finally { setSubmitting(false); }
  };

  // 打断并补充（B8）：收下补充，并作废当前这一步（在途的模型 / 工具调用）——任务不结束，补充进下一次请求
  const chooseInterrupt = async () => {
    if (!pendingSend?.runId || submitting) return;
    setSubmitting(true);
    setPending(null);
    try {
      const { goal: text, files } = pendingSend.request;
      const note = files?.length ? '\n\n' + t('chat.reference') + ' ' + JSON.stringify(files) : '';
      await api.injectRunInput(pendingSend.runId, text + note, false, 'interrupt');
      consumeDraft(pendingSend);
      if (selection.current.runId === pendingSend.runId) setInjectNote(t('chat.interruptDone'));
    } catch (err: any) {
      if (selection.current.runId === pendingSend.runId) setInjectNote(t('chat.injectFailed', { message: err.message }));
    } finally { setSubmitting(false); }
  };

  const enqueue = (message: ChatMessageDraft) => {
    if (queuedFollowUp) return;
    setQueue(prev => [...prev, message]);
    consumeDraft(message);
    setPending(null);
  };

  const cancelPendingSend = () => {
    setPending(null);
    focusComposer();
  };

  // 拒绝时可以留一句说明：模型据此改做法，而不是硬失败或放弃
  const decide = async (approvalId: string, approved: boolean, reason?: string) => {
    if (!activeRunId) return;
    await api.resolveApproval(activeRunId, approvalId, approved, undefined, reason);
  };

  const handleDeleteRun = async (runId: string) => {
    if (!confirm(t('chat.confirmDeleteRun'))) return;
    try {
      await api.deleteRun(runId);
      if (activeRunId === runId) { setActiveRunId(null); setCurrentSessionId(null); }
      await loadSessions();
    } catch (err: any) { alert(t('chat.deleteFailed', { message: err.message })); }
  };

  const handleDeleteSession = async (sessionId: string | null) => {
    if (!sessionId) { alert(t('chat.deleteSessionNotGrouped')); return; }
    if (!confirm(t('chat.confirmDeleteSession'))) return;
    try {
      await api.deleteSession(sessionId);
      if (currentSessionId === sessionId) { setCurrentSessionId(null); }
      if (activeRunId && sessions.some(s => s.sessionId === sessionId && s.runs.some(r => r.id === activeRunId))) {
        setActiveRunId(null);
      }
      await loadSessions();
    } catch (err: any) { alert(t('chat.deleteFailed', { message: err.message })); }
  };

  const followUp = async (runId: string, action: 'continue' | 'revise', text: string) => {
    if (!currentSessionId || submitting) return;
    setSubmitting(true);
    try {
      const result = await submitRun(supportsFollowUp
        ? { sessionId: currentSessionId, goal: text, followUp: { runId, action } }
        : { sessionId: currentSessionId, goal: t('chat.resumeLegacy'), continueSession: true, workspaceId: workspaceId || undefined },
        action + ':' + runId);
      const sid = result.sessionId ?? currentSessionId;
      setQueue(prev => prev.map(m => m.runId === runId
        ? { ...m, runId: result.runId, request: { ...m.request, sessionId: sid } } : m));
      if (selection.current.sessionId === currentSessionId && selection.current.runId === activeRunId) {
        openThread(sid, result.runId);
        if (sid === currentSessionId) void loadSessionThread(sid);
      }
      void loadSessions();
    } finally { setSubmitting(false); }
  };

  const continueRun = async (typed = false) => {
    if (!activeRunId) return;
    try {
      await followUp(activeRunId, 'continue', t('chat.continueRun'));
      if (typed) updateDraft(d => d.text === goal ? { ...d, text: '' } : d);
    } catch (err: any) { alert(t('chat.continueFailed', { message: err.message })); }
  };

  // 阶段汇报可能先于 HTTP 回执到达。已显示的汇报不应被旧回执重新标为等待中。
  const latestReport = useMemo(() => {
    for (let i = events.length - 1; i >= 0; i--) {
      const e = events[i];
      if (e.type === 'loop.progress_report' || e.type === 'run.report_requested') return e;
    }
  }, [events]);
  const requested = latestReport?.type === 'run.report_requested';
  const pendingReport = runExecuting && (requested || Boolean(reportRequest && reportRequest.previous === latestReport?.eventId));
  const notice = pendingReport && (requested || reportRequest?.sent) ? t('chat.reportNowSent') : injectNote;

  const reportNow = async () => {
    if (!activeRunId || pendingReport) return;
    const request = { previous: latestReport?.eventId, sent: false };
    setReportRequest(request);
    setInjectNote(null);
    try {
      await api.injectRunInput(activeRunId, supportsFollowUp ? '' : t('chat.reportLegacy'), supportsFollowUp);
      setReportRequest(r => r === request ? { ...r, sent: true } : r);
    } catch {
      setReportRequest(r => r === request ? null : r);
      if (selection.current.runId === activeRunId) alert(t('chat.reportFailed'));
    }
  };

  const cancel = async () => {
    if (!activeRunId) return;
    try { await api.cancelRun(activeRunId); }
    catch { alert(t('chat.pauseFailed')); }
  };

  const checking = view.pendingApprovals.length > 0 || Boolean(activeQ);

  const query = search.trim().toLowerCase();
  const visibleCollections = useMemo(() => !query ? collections : collections.map(c => ({
    ...c, sessions: c.sessions.filter(s => s.title?.toLowerCase().includes(query) || s.runs.some(r => r.goal.toLowerCase().includes(query))),
  })).filter(c => c.sessions.length), [collections, query]);
  // 不搜索时按"已固定 / 进行中 / 等你处理 / 今天 / 更早 / 已收起"分组；搜索时照旧平铺
  const groupedCollections = useMemo(() => (query ? [] : groupCollections(
    collections.map(col => ({ col, ...col.activity })),
    sessionPrefs,
  )), [collections, query, sessionPrefs]);
  const newDrafts = unsent.filter(([id, d]) => !sessions.some(s => s.sessionId === id)
    && (!query || d.text.toLowerCase().includes(query)));
  const workspaceLocked = uploading || uploadedFiles.length > 0 || Boolean(queuedFollowUp);
  const activeGoal = promptText(activeRun?.goal ?? activeSummary?.goal ?? snapshot?.goal ?? '');
  const activeGroup = collections.find(c => c.sessions.length > 1 && c.sessions.some(s => s.sessionId === currentSessionId))?.root;
  useEffect(() => {
    if (activeGroup) setExpandedSets(prev => new Set(prev).add(activeGroup));
  }, [activeGroup, currentSessionId]);
  const pin = sessionRuns.find(r => r.older);
  const loaded = sessionRuns.length - (pin ? 1 : 0);
  const earlierButton = loaded > 0 && loaded < turnCount && (
    <div className="text-center py-2 text-xs text-fg-muted">
      {earlier === 'failed' && <p role="alert">{t('chat.earlierFailed')}</p>}
      <button className="inline-flex items-center gap-1.5 text-brand py-2 px-3 cursor-pointer"
        aria-label={t('chat.loadEarlier')} disabled={earlier === 'loading'} onClick={() => loadSessionThread(currentSessionId, loaded)}>
        {earlier === 'loading' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <ArrowUp className="w-3.5 h-3.5" />}
        {t('chat.loadEarlier')} · {loaded} / {turnCount}
      </button>
    </div>
  );
  const heading = sessionRuns.find(r => r.id === target)?.goal ?? session?.title ?? session?.runs.at(-1)?.goal ?? sessionRuns[0]?.goal ?? activeGoal;

  useEffect(() => {
    if (!visible || !preview) return;
    const esc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPreview(null);
    };
    window.addEventListener('keydown', esc);
    return () => window.removeEventListener('keydown', esc);
  }, [visible, preview]);

  /** 一条对话集的图钉（固定 / 取消固定，作用于集里所有会话）与"收起" */
  const collectionActions = (col: { root: string; sessions: SessionItem[] }) => {
    const ids = collectionActivity(col).sessionIds;
    const pinned = ids.some(id => sessionPrefs.pinned.includes(id));
    return (
      <>
        <button
          data-testid="session-pin"
          title={pinned ? t('chat.session.unpin') : t('chat.session.pin')}
          aria-pressed={pinned}
          onClick={() => updateSessionPrefs(togglePinned(sessionPrefs, ids))}
          className={`chat-icon transition-opacity ${pinned ? 'text-brand' : 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100'}`}
        >
          {pinned ? <PinOff className="w-3.5 h-3.5" /> : <Pin className="w-3.5 h-3.5" />}
        </button>
        <button
          data-testid="session-collapse"
          title={t('chat.session.collapse')}
          onClick={() => updateSessionPrefs(setSessionCollapsed(sessionPrefs, col.root, true))}
          className="chat-icon opacity-0 group-hover:opacity-100 focus-visible:opacity-100 transition-opacity"
        >
          <ChevronsDownUp className="w-3.5 h-3.5" />
        </button>
      </>
    );
  };

  /** 侧栏单条会话条目（集合内嵌入时缩进）；col = 它所在的对话集（有它才给图钉 / 收起） */
  const renderSessionItem = (s: SessionItem, nested = false, col?: { root: string; sessions: SessionItem[] }) => {
    const isSession = Boolean(s.sessionId);
    const active = visible && (isSession ? currentSessionId === s.sessionId : activeRunId === s.runs[0]?.id);
    const status = (s.runs[0]?.id === activeRunId && view.runStatus) || s.runs[0]?.status || '';
    const match = query ? s.runs.find(r => r.goal.toLowerCase().includes(query)) : undefined;
    const turns = s.count ?? s.runs.length;
    const title = match?.goal || s.title || s.runs.at(-1)?.goal || t('chat.conversation');
    return (
      <div
        key={s.sessionId ?? `ungrouped-${s.runs[0]?.id}`}
        data-testid="session-item"
        data-session={s.sessionId ?? ''}
        className={`group session-row flex items-center w-full rounded-lg ${nested ? 'pl-2' : ''} ${active ? 'bg-bg-elev' : 'hover:bg-bg-raise'}`}
      >
        <button className="flex-1 min-w-0 text-left py-2.5 pl-3 cursor-pointer rounded-xl" title={title}
          aria-current={active ? 'true' : undefined} onClick={() => {
            if ((match || !visible) && s.sessionId) navigate('/chat?' + new URLSearchParams({ session: s.sessionId, ...(match ? { run: match.id } : {}) }));
            else openThread(s.sessionId, s.runs[0]?.id ?? null);
          }}>
          <p className={`truncate text-[13px] ${active ? 'text-fg-primary font-medium' : 'text-fg-secondary'}`}>{nested && !match && col?.root === s.sessionId ? t('chat.originalThread') : title}</p>
          <p className="session-meta" data-status={status}>
            <span className={`status-dot ${status}`} />
            {unsent.some(([id]) => id === s.sessionId) && <span className="text-brand">{t('chat.draft')}</span>}
            {t(statusLabel(status))}
            {turns > 1 && <span>· {t('chat.turns', { count: turns })}</span>}
            <span className="session-date ml-auto">{new Date(s.runs[0]?.createdAt ?? 0).toLocaleDateString(undefined, { month: 'numeric', day: 'numeric' })}</span>
          </p>
        </button>
        <div className="session-actions">
        {col && !nested && collectionActions(col)}
        <button
          onClick={() => {
            if (isSession) handleDeleteSession(s.sessionId);
            else handleDeleteRun(s.runs[0]?.id ?? '');
          }}
          title={isSession ? t('chat.deleteThread') : t('chat.deleteConversation')}
          className="chat-icon opacity-0 group-hover:opacity-100 focus-visible:opacity-100 hover:text-status-danger transition-opacity"
        >
          <Trash2 className="w-3.5 h-3.5" />
        </button>
        </div>
      </div>
    );
  };

  /** 一个对话集：单会话 = 单条目；多会话 = 可折叠对话集（点开看全部对话线：原对话 + 分支） */
  const renderCollection = (col: { root: string; sessions: SessionItem[]; topic: string }) => {
    if (col.sessions.length <= 1) return renderSessionItem(col.sessions[0], false, col);
    const expanded = Boolean(query) || expandedSets.has(col.root);
    const totalRuns = col.sessions.reduce((n, s) => n + (s.count ?? s.runs.length), 0);
    return (
      <div key={col.root} className="thread-set">
        <div className="group session-row flex items-center bg-bg-elev/40 hover:bg-bg-elev/60">
          <button
            title={col.topic}
            aria-expanded={expanded}
            onClick={() => setExpandedSets(prev => {
              const next = new Set(prev);
              next.has(col.root) ? next.delete(col.root) : next.add(col.root);
              return next;
            })}
            className="flex-1 min-w-0 pl-2.5 py-2 text-fg-secondary flex items-center gap-1.5 cursor-pointer text-left"
          >
            {expanded ? <ChevronDown className="w-3 h-3 shrink-0" /> : <ChevronRight className="w-3 h-3 shrink-0" />}
            <span className="min-w-0">
              <span className="block truncate text-[13px] font-medium">{col.topic}</span>
              <span className="mt-1 flex items-center gap-1.5 text-[11px] text-fg-muted">
                <GitBranch className="w-3 h-3 text-brand shrink-0" />
                {t('chat.threadsRuns', { threads: col.sessions.length, runs: totalRuns })}
              </span>
            </span>
          </button>
          <span className="session-actions">{collectionActions(col)}</span>
        </div>
        <Fold open={expanded}>
          <div className="pb-1">
            {col.sessions.map(s => renderSessionItem(s, true, col))}
          </div>
        </Fold>
      </div>
    );
  };

  return (
    <div className="assistant-desk">
      {queue.map(message => (
        <WaitForRun key={message.runId} runId={message.runId!} visibleEvents={message.runId === activeRunId ? events : undefined} onFinish={() => {
          setQueue(prev => prev.filter(item => item !== message));
          void sendGoal(message, true);
        }} />
      ))}
      <AssistantNav compact={collapsed} collapse={() => setCollapsed(v => !v)} attention={attention} connected={connectedGlobal}
        empty={visible && !activeRunId} onNew={() => visible ? newThread() : navigate('/chat?new=1')}>
        <div className="recent-heading">
          <button aria-expanded={recentOpen} onClick={() => setRecentOpen(v => !v)}>
            {t('app.recentChats')}<ChevronDown size={15} />
          </button>
          <details className="pop-menu history-options">
            <summary aria-label={t('app.historyOptions')} title={t('app.historyOptions')}><ListFilter size={16} /></summary>
            <div>
          <label className="relative flex items-center">
            <Search className="pointer-events-none absolute left-3 w-3.5 h-3.5 text-fg-muted" />
            <input type="search" placeholder={t('chat.searchHistory')} aria-label={t('chat.searchHistory')} className="min-w-0 w-full text-xs py-2.5 pl-9 pr-3 rounded-xl" value={search} onChange={e => setSearch(e.target.value)} />
          </label>
          <label className="flex items-center gap-2 text-[11px] text-fg-muted" title={t('chat.autoCollapseHint')}>
            <span className="shrink-0 truncate">{t('chat.autoCollapseLabel')}</span>
            <select
              data-testid="session-autocollapse"
              aria-label={t('chat.autoCollapseLabel')}
              value={String(sessionPrefs.autoCollapseDays)}
              onChange={e => updateSessionPrefs({ ...sessionPrefs, autoCollapseDays: Number(e.target.value) })}
              className="shrink-0 w-[5.5rem] text-xs py-1 px-1.5 rounded-lg cursor-pointer text-right"
            >
              {AUTO_COLLAPSE_CHOICES.map(days => (
                <option key={days} value={String(days)}>{days === 0 ? t('chat.autoCollapse.off') : t('chat.autoCollapse.days', { n: days })}</option>
              ))}
            </select>
          </label>
            </div>
          </details>
        </div>
        <div className="recent-clip" data-open={recentOpen} inert={!recentOpen}>
        <div className="recent-list">
          {query && <button className="history-query" onClick={() => setSearch('')}>{search}<X size={14} /></button>}
          {newDrafts.map(([id, d]) => (
            <button key={id} className="w-full text-left py-2.5 px-3 rounded-xl hover:bg-bg-raise aria-[current=true]:bg-bg-elev"
              aria-current={currentSessionId === id ? 'true' : undefined}
              onClick={() => { if (visible) { openThread(id, null); focusComposer(); } else navigate('/chat?' + new URLSearchParams({ session: id! })); }}>
              <p className="text-[13px] truncate">{d.text.trim() || d.files[0]}</p>
              <span className="text-brand text-[11px]">{t('chat.draft')}</span>
            </button>
          ))}
          {historyFailed && <p role="alert" className="text-xs text-status-warn px-3 py-2">
            {t('chat.historyFailed')} <button className="underline" onClick={() => void loadSessions()}>{t('tasks.retry')}</button>
          </p>}
          {query && <Link to={'/tasks?' + new URLSearchParams({ q: search.trim() })} className="block text-xs text-brand px-3 py-2">{t('chat.browseAll')}</Link>}
          {!historyFailed && !newDrafts.length && visibleCollections.length === 0 && <p className="text-xs text-fg-muted p-2">{t(query ? 'chat.noMatch' : 'chat.noHistory')}</p>}
          {query
            ? visibleCollections.map(col => renderCollection(col))
            : groupedCollections.map(g => (
              <div key={g.name} data-testid="session-group" data-group={g.name} className="space-y-1">
                {g.name === 'collapsed' ? (
                  <>
                    <button
                      data-testid="session-collapsed-toggle"
                      aria-expanded={showCollapsed}
                      onClick={() => setShowCollapsed(v => !v)}
                      className="w-full px-3 py-1.5 text-[11px] text-fg-muted flex items-center gap-1.5 cursor-pointer hover:text-fg-secondary text-left"
                    >
                      {showCollapsed ? <ChevronDown className="w-3 h-3 shrink-0" /> : <ChevronRight className="w-3 h-3 shrink-0" />}
                      {t('chat.group.collapsed')}
                      <span>({g.items.length})</span>
                    </button>
                    {showCollapsed && (
                      <>
                        <p className="px-3 pb-1 text-[10px] text-fg-disabled">{t('chat.autoCollapseHint')}</p>
                        {g.items.map(({ col }) => renderCollection(col))}
                      </>
                    )}
                  </>
                ) : (
                  <>
                    <div className="px-3 pt-2 pb-0.5 text-[11px] text-fg-muted flex items-center justify-between">
                      <span>{t(`chat.group.${g.name}`)}</span>
                      <span>({g.items.length})</span>
                    </div>
                    {g.items.map(({ col }) => renderCollection(col))}
                  </>
                )}
              </div>
            ))}
          {hasMore && <button disabled={loadingSessions} onClick={more} className="block w-full py-3 text-xs text-brand">{t('chat.moreSessions')}</button>}
        </div>
        </div>
      </AssistantNav>
      <main className={`flex-1 min-w-0 h-dvh ${visible ? 'overflow-hidden' : 'overflow-auto'}`}>
        {!visible ? children : <div className="chat-shell flex h-dvh">
      <div className="chat-main flex-1 flex flex-col min-w-0" data-empty={!activeRunId} data-dragging={dragging}
        onDragOver={e => {
          if (!e.dataTransfer.types.includes('Files')) return;
          e.preventDefault(); setDragging(true);
        }}
        onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false); }}
        onDrop={e => {
          setDragging(false);
          if (!e.dataTransfer.files.length) return;
          e.preventDefault();
          void handleUpload(Array.from(e.dataTransfer.files));
        }}>
        {dragging && <div className="file-drop">{t(workspaceId ? 'chat.dropFiles' : 'chat.uploadNeedWorkspace')}</div>}
        <div className="chat-heading">
          <div className="conversation-title">
            <h1 className="text-sm font-semibold text-fg-primary truncate" title={heading}>{heading || t('chat.title')}</h1>
            <div className="flex items-center gap-2 text-xs text-fg-muted mt-0.5">
              {activeRunId && !unreadable && <span className="sr-only" title={connected ? t('chat.liveConnected') : undefined}>{t(statusLabel(view.runStatus || (checking ? 'waiting_human' : activeSummary?.status || 'running')))}</span>}
              {view.answerMode === 'quick' && (
                <span className="ml-2 inline-flex items-center gap-1 text-brand" data-testid="answer-mode-badge" title={t('chat.answerMode.tip')}>
                  <Zap className="w-3 h-3" />
                  {t('chat.answerMode.badge')}
                </span>
              )}
              {activeRunId && events.length > 0 && (
                <details key={activeRunId} className="run-usage"
                  onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) e.currentTarget.open = false; }}
                  onKeyDown={e => { if (e.key === 'Escape') e.currentTarget.open = false; }}>
                  <summary className="inline-flex items-center gap-1 hover:text-brand cursor-pointer">
                  <span className="sr-only">{t('chat.usage')}</span>
                    {tokenUsage && tokenUsage.percent >= 85 && <span className="text-status-warn">{tokenUsage.percent}%</span>}
                    <ChevronDown className="w-3 h-3" />
                  </summary>
                  <div className="run-usage-panel">
                    {tokenUsage && <p title={t('chat.tokenUsageTooltip')}>
                      <Coins className="w-3.5 h-3.5" /> Tokens
                      <span className="ml-auto">{tokenUsage.used.toLocaleString(lang)}
                        {tokenUsage.budget > 0 && ' / ' + tokenUsage.budget.toLocaleString(lang)}</span>
                    </p>}
                    {ctxUsage && ctxUsage.contextMax > 0 && <p title={t('chat.contextUsageTooltip', { messages: ctxUsage.messageCount, files: ctxUsage.sessionContext?.fileCount ?? 0 })}>
                      <Database className="w-3.5 h-3.5" />{t('chat.contextChars')}
                      <span className="ml-auto">{ctxUsage.contextChars.toLocaleString(lang)} / {ctxUsage.contextMax.toLocaleString(lang)}</span>
                    </p>}
                    {cost && <p data-testid={cost.costUsd === null ? 'cost-unpriced' : 'cost-estimate'} title={t('chat.costTooltip')}>
                      {cost.costUsd === null ? t('chat.costNone') : t('chat.costEstimate', { cost: formatCostUsd(cost.costUsd) })}
                    </p>}
                    <p>{t('chat.eventCount', { count: events.length })} · {t('chat.toolCallsCount', { count: view.toolCards.length })}</p>
                  </div>
                </details>
              )}
            </div>
          </div>
          {/* 工作区选择器 + 快捷新建 + 权限快改 */}
          <div className="workspace-controls" title={workspaceLocked ? t('chat.workspaceLock') : t('chat.workspace')}>
            {needsSetup && <Link className="setup-model" to="/settings?section=models">{t('chat.setupModel')}</Link>}
            <FolderOpen size={18} />
            <Select
              value={workspaceId}
              aria-label={t('chat.workspace')}
              disabled={workspaceLocked}
              onChange={e => {
                if (e.target.value === '__new__') { newWorkspace(); return; }
                setPending(null);
                setWorkspaceId(e.target.value);
              }}
              className="workspace-choice min-w-0 !text-xs"
            >
              <option value="">{t(workspaceId ? 'chat.workspaceDontBind' : 'chat.workspaceUnbound')}</option>
              {workspaces.map(w => (
                <option key={w.id} value={w.id}>{w.name}</option>
              ))}
              <option value="__new__">{t('chat.newWorkspaceOption')}</option>
            </Select>
            {workspaceId && <>
              <Link to="/settings?section=workspaces" title={t('chat.managePermission')} aria-label={t('chat.managePermission')}><ShieldCheck size={19} /></Link>
              <Select
                value={workspaces.find(w => w.id === workspaceId)?.permission ?? 'ask'}
                onChange={e => changePermission(e.target.value)}
                className="workspace-permission !text-xs"
                aria-label={t('chat.permissionTitle')}
                title={t('chat.permissionTitle')}
              >
                <option value="readonly">{t('chat.permReadonly')}</option>
                <option value="ask">{t(autoFiles ? 'chat.autoGlobal' : 'chat.permAsk')}</option>
                <option value="auto">{t('chat.permAuto')}</option>
              </Select>
            </>}
          </div>
        </div>

        {/* 运行视图 */}
        <ConversationScroll runId={activeRunId} targetRunId={selectedRun}>
          {targetUnavailable && <div className="work-error" role="alert">
            {t('chat.targetUnavailable')}<button onClick={() => loadSessionThread(currentSessionId)}>{t('tasks.retry')}</button>
          </div>}
          {!activeRunId && !threadFailed && !targetUnavailable && (
            <div className="chat-welcome">
              <img src="/coral-branch.svg" alt="" />
              <h2>{t('chat.emptyGoalTitle')}</h2>
            </div>
          )}

          {/* 会话线程：此前的轮次（静态问答气泡）— 多轮对话连续视图 */}
          {!pin && earlierButton}
          {sessionRuns
            .filter(r => r.id !== activeRunId)
            .map(r => (
              <div key={r.id} data-turn={r.id} className={`space-y-3 msg-enter ${r.fork_from_seq != null ? 'ml-8 border-l-2 border-brand/30 pl-3' : ''}`}>
                {r.id === selectedRun && <p className="text-xs text-brand font-medium">{t('chat.taskTarget')}</p>}
                <BranchSource run={r} />
                <PromptBubble goal={r.goal} attachments={<SentAttachments names={runAttachments[r.id]} preview={name => openPreview(name, r.workspace_id)} />}
                  save={!supportsFollowUp || automation ? undefined : value => followUp(r.id, 'revise', value)} />
                <TurnIdentity status={r.status} endReason={r.end_reason} />
                {r.status === 'cancelled' && r.final_content
                  ? <ProgressNote text={r.final_content} label={t('chat.earlierDraft')} />
                  : r.final_content?.trim() && (
                  <div className="flex justify-start">
                    <div className="min-w-0 w-full chat-bubble-ai">
                      <Markdown text={deliveredText(r.final_content, allArtifacts[r.id], t('chat.delivered'))} />
                      <ReplyActions runId={r.id} text={r.final_content} />
                    </div>
                  </div>
                )}
                {delivery(r.id, r.workspace_id)}
                <ProcessSection runId={r.id} actions={r.status === 'completed' && (!r.end_reason || r.end_reason === 'final_answer') && !automation && r.final_content?.trim()
                  ? <ReuseActions goal={r.goal} /> : null} />
                {r.older && earlierButton}
              </div>
            ))}
          {unreadable && <div className="work-error" role="alert">
            {t('chat.runUnavailable')}<button onClick={reload}>{t('tasks.retry')}</button>
          </div>}
          {activeRunId && (!unreadable || view.runStatus) && <RunLiveView key={activeRunId} runId={activeRunId}
            onEdit={!currentSessionId || !supportsFollowUp || automation ? undefined : value => followUp(activeRunId, 'revise', value)}
            goal={activeGoal} attachments={runAttachments[activeRunId]} branch={activeRun}
            preview={name => openPreview(name, sourceWorkspace)}
            delivery={delivery(activeRunId, sourceWorkspace)} allowReuse={!automation} checking={checking}
            controls={runExecuting && <>
              {!checking && view.answerMode !== 'quick' && <button onClick={reportNow} disabled={pendingReport} title={t('chat.reportNowSent')}>
                <FileText size={16} />{t(pendingReport ? 'chat.interimPending' : 'chat.reportNow')}
              </button>}
              <button onClick={cancel} title={t('chat.pause')} aria-label={t('chat.pause')}><Pause size={16} />{t('chat.compactPause')}</button>
            </>}
            view={view} events={events} streamingText={streamingText} replay={!deltas.at(-1)?.receivedAt} fullFinal={fullFinal} artifacts={allArtifacts[activeRunId]} thinking={thinking} rateLimit={rateLimit}
            reasoning={thinking && reasoning && reasoning.step === thinking.step ? reasoning : null}
            onDecide={decide} onContinue={automation || !currentSessionId ? undefined : () => continueRun()}
            onRestoreInput={automation ? undefined : text => {
              // 没送达的补充放回输入框：已有草稿就接在后面另起一行，不覆盖
              updateDraft(d => ({ ...d, text: d.text.trim() ? `${d.text}\n${text}` : text }));
              composer.current?.focus();
            }} />}
          {/* 验证判决卡：级别徽章 + 逐行结果；失败行一键采纳为永久检查（一错一规） */}
          {verifyVerdict && verifyVerdict.totalCount > 0 && (
            <div className={`p-2.5 rounded-xl [overflow-wrap:anywhere] ${verifyVerdict.passed ? 'border-emerald-400/40 bg-emerald-400/5' : 'border-orange-400/40 bg-orange-400/5'}`}>
              <button className="flex w-full items-center gap-2 text-left" aria-expanded={checksOpen} onClick={() => setShowChecks(!checksOpen)}>
                {verifyVerdict.passed
                  ? <ShieldCheck className="w-4 h-4 text-status-success shrink-0" />
                  : <ShieldAlert className="w-4 h-4 text-status-warn shrink-0" />}
                <span className="text-xs font-medium text-fg-primary">
                  {t('chat.verifyTitle', { p: verifyVerdict.passedCount, n: verifyVerdict.totalCount })}
                </span>
                <span className={`text-[10px] px-1.5 py-px rounded ${verifyVerdict.level >= 4 ? 'bg-emerald-400/15 text-status-success' : 'bg-orange-400/15 text-status-warn'}`}>
                  {t('chat.verifyLevel', { l: verifyVerdict.level })}
                </span>
                {verifyVerdict.rounds > 1 && <span className="text-[10px] text-fg-muted">{t('chat.verifyRounds', { r: verifyVerdict.rounds })}</span>}
                <ChevronDown className={`ml-auto w-4 h-4 text-fg-muted transition-transform ${checksOpen ? 'rotate-180' : ''}`} />
              </button>
              <Fold open={checksOpen}><div className="space-y-1 pt-2">
                {(verifyVerdict.results ?? []).map((r: any, i: number) => (
                  <div key={i} className={`flex items-start gap-1.5 text-[11px] ${r.pass ? 'text-fg-muted' : 'text-fg-secondary'}`}>
                    <span className="shrink-0">{r.pass ? '✓' : r.unverifiable ? '？' : '✗'}</span>
                    <span className="flex-1">{r.line}{!r.pass && r.evidence ? <span className="text-fg-muted"> — {r.evidence}</span> : null}</span>
                    {!r.pass && (
                      <button
                        onClick={() => promoteLine(r.line)}
                        disabled={promotedLines.has(r.line)}
                        className="shrink-0 text-[10px] px-1.5 py-px rounded bg-bg-elev/60 text-fg-muted hover:text-brand cursor-pointer disabled:opacity-50"
                      >
                        {promotedLines.has(r.line) ? t('chat.verifyPromoted') : t('chat.verifyPromote')}
                      </button>
                    )}
                  </div>
                ))}
              </div></Fold>
            </div>
          )}
        </ConversationScroll>

        {/* 右侧产物预览抽屉（md/txt/json/csv 直读；docx 提取全文；pdf/图片浏览器原生渲染） */}
        {preview?.open && (
          <div className="preview-pane fixed inset-y-0 right-0 max-w-[94vw] bg-bg-panel shadow-2xl z-40 flex flex-col">
            <PaneHandle preview />
            <div className="flex items-center gap-2 px-4 py-3 border-b border-glass-border shrink-0">
              <FileText className="w-4 h-4 text-brand shrink-0" />
              <span className="text-sm font-medium text-fg-primary truncate flex-1" title={preview.name}>{preview.name}</span>
              {preview.rawUrl && (
                <a href={previewDownload} download={preview.name} className="text-xs text-fg-muted hover:text-brand flex items-center gap-1 shrink-0">
                  <Download className="w-3.5 h-3.5" /> {t('chat.download')}
                </a>
              )}
              <button onClick={() => setPreview(null)} className="text-fg-muted hover:text-status-danger cursor-pointer p-1 shrink-0" title={t('chat.closePreview')}>
                <XCircle className="w-4 h-4" />
              </button>
            </div>
            <div className="flex-1 overflow-auto">
              {preview.loading && (
                <div className="flex items-center justify-center h-32 text-fg-muted text-xs gap-2">
                  <Loader2 className="w-4 h-4 animate-spin" /> {t('chat.loadingPreview')}
                </div>
              )}
              {preview.error && <p className="p-4 text-xs text-status-danger">{preview.error}</p>}
              {preview.note && preview.kind === 'text' && <p className="text-xs mb-3">{preview.note}</p>}
              {!preview.loading && !preview.error && preview.kind === 'text' && (
                /\.(md|markdown)$/i.test(preview.name ?? '')
                  ? <div className="p-4"><Markdown text={preview.content ?? ''} /></div>
                  : <pre className="p-4 text-xs font-mono text-fg-secondary whitespace-pre-wrap break-words leading-5">{preview.content}</pre>
              )}
              {!preview.loading && !preview.error && preview.kind === 'pdf' && preview.rawUrl && (
                <iframe src={preview.rawUrl} title={t('chat.pdfPreview')} className="w-full h-full border-0" />
              )}
              {!preview.loading && !preview.error && preview.kind === 'image' && preview.rawUrl && (
                <div className="p-4 flex justify-center"><img src={preview.rawUrl} alt={preview.name} className="max-w-full rounded-lg border border-glass-border" /></div>
              )}
              {!preview.loading && !preview.error && preview.kind === 'binary' && (
                <div className="p-6 text-center text-xs text-fg-muted space-y-2">
                  <p>{preview.note ?? t('chat.previewUnsupported')}</p>
                </div>
              )}
            </div>
          </div>
        )}

        {/* 输入区 */}
        <div className="composer-area">
          {draft?.sendError && <div role="alert" className="chat-column flex gap-2 text-sm text-status-warn items-center mb-2">
            <span className="flex-1 min-w-0 break-words">{t('chat.unsentError')} · {draft.sendError}</span>
            {draft.retry && <button className="underline shrink-0" disabled={submitting || uploading}
              onClick={() => void sendGoal(draft.retry!)}>{t('tasks.retry')}</button>}
            <button className="chat-icon" onClick={() => updateDraft(d => ({ ...d, sendError: undefined, retry: undefined }))} aria-label={t('chat.dismissError')}>
              <X className="w-4 h-4" />
            </button>
          </div>}
          {threadFailed && <div className="chat-column mb-2 flex items-center gap-3 text-sm text-status-warn" role="alert">
            {t('chat.threadFailed')}
            <button className="underline" onClick={() => loadSessionThread(currentSessionId)}>{t('tasks.retry')}</button>
          </div>}
          {uploadedFiles.length > 0 && (
            <div className="chat-column max-h-[12dvh] overflow-y-auto mb-2 flex flex-wrap gap-1.5 items-center">
              {uploadedFiles.map(name => (
                <span key={name} className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs bg-status-success/10 text-status-success border border-status-success/30">
                  <Type className="w-3 h-3" /> {name}
                  <button className="text-status-success/60 hover:text-status-danger cursor-pointer" title={t('chat.removeFromList')} onClick={() => updateDraft(d => ({ ...d, files: d.files.filter(f => f !== name) }))}>×</button>
                </span>
              ))}
              <span className="text-[11px] text-fg-muted ml-1">{t('chat.attachmentStagingHint')}</span>
            </div>
          )}
          <div ref={choicesAnchor} className="chat-column relative">
            {slashOpen && <ComposerChoices items={slashMatches} index={highlighted} onPick={pickSlash} />}
            {/* @ 文件引用弹窗（引用工作区文件作为上下文） */}
            {atOpen && (
              <div className="composer-choices file-choices">
                <div className="px-3 py-2 text-xs text-fg-muted">{t('chat.atFileHint')}</div>
                <div role="listbox" id="file-choices" aria-label={t('chat.reference')} className="overflow-y-auto">
                  {atMatches.map((f, i) => (
                    <button key={f.rel} role="option" tabIndex={-1} id={'file-choice-' + i} title={f.rel}
                      aria-selected={i === fileIndex} onMouseDown={e => e.preventDefault()} onClick={() => pickAt(f.rel)}>
                      <FileText className="w-3.5 h-3.5" />
                      <span className="text-left truncate">{f.rel}</span>
                      <span className="text-xs text-fg-muted">{(f.size / 1024).toFixed(1)} KB</span>
                    </button>
                  ))}
                </div>
              </div>
            )}
            {/* 提示词优化弹层（✨ 结果预览：采用 / 放弃） */}
            {optimizer && (
              <div className="absolute bottom-full left-0 right-0 mb-2 bg-bg-panel border border-brand/30 rounded-xl shadow-2xl overflow-hidden z-20 expand-anim">
                <div className="px-3 py-1.5 text-[10px] text-fg-muted border-b border-glass-border/60 bg-bg-elev/40 flex items-center gap-2">
                  <Wand2 className="w-3 h-3 text-brand" /> {t('chat.promptOptimize')}
                  {optimizer.original && (
                    <details className="ml-auto">
                      <summary className="cursor-pointer text-fg-muted hover:text-fg-secondary">{t('chat.viewOriginal')}</summary>
                      <p className="mt-1 max-h-24 overflow-auto text-xs text-fg-muted whitespace-pre-wrap">{optimizer.original}</p>
                    </details>
                  )}
                  <button className="ml-2 text-fg-muted hover:text-status-danger cursor-pointer" onClick={() => setOptimizer(null)} title={t('chat.close')}>✕</button>
                </div>
                <div className="p-3">
                  {optimizer.loading && (
                    <p className="text-xs text-fg-muted flex items-center gap-2 py-3"><Loader2 className="w-3.5 h-3.5 animate-spin" /> {t('chat.optimizing')}</p>
                  )}
                  {optimizer.error && !optimizer.loading && <p className="text-xs text-status-danger py-2">{optimizer.error}</p>}
                  {optimizer.optimized && !optimizer.loading && (
                    <>
                      <textarea
                        className="w-full min-h-24 max-h-56 resize-y bg-bg-elev/60 border border-glass-border/50 rounded-lg px-3 py-2 text-sm text-fg-primary focus:outline-none focus:ring-1 focus:ring-brand/40"
                        value={optimizer.optimized}
                        onChange={e => setOptimizer(o => o ? { ...o, optimized: e.target.value } : o)}
                      />
                      <div className="flex gap-2 mt-2 justify-end">
                        <Button variant="ghost" onClick={() => setOptimizer(null)}>{t('chat.discard')}</Button>
                        <Button onClick={() => { setGoal(optimizer.optimized ?? ''); setOptimizer(null); focusComposer(); }}>
                          {t('chat.applyOptimized')}
                        </Button>
                      </div>
                    </>
                  )}
                </div>
              </div>
            )}
            <div className="max-h-[32dvh] overflow-y-auto [overflow-wrap:anywhere]">
            {/* 反问问题卡：选择题 + 推荐位 + 自由补充；多问共存可切换。
                任务已终态就不显示 — 等待中的问题只对"还在跑的任务"有意义
                （服务重启被中断的任务，事件流里可能留着没有下文的 question.asked） */}
            {activeQ && activeRunId && !view.runStatus && (
              <div className="mb-2 p-3 rounded-lg border border-amber-400/40 bg-amber-400/5">
                <div className="flex items-center gap-2 mb-2">
                  <HelpCircle className="w-4 h-4 text-amber-400 shrink-0" />
                  <p className="text-xs font-medium text-fg-primary flex-1">{activeQ.question}</p>
                  {pendingQuestions.length > 1 && (
                    <span className="text-[10px] px-1.5 py-px rounded bg-bg-elev/60 text-fg-muted shrink-0">
                      {t('chat.askCounter', { i: pendingQuestions.indexOf(activeQ) + 1, n: pendingQuestions.length })}
                    </span>
                  )}
                </div>
                {pendingQuestions.length > 1 && (
                  <div className="flex gap-1 mb-2 flex-wrap">
                    {pendingQuestions.map((q, i) => (
                      <button
                        key={q.questionId}
                        onClick={() => setActiveQIdx(i)}
                        className={`text-[10px] px-2 py-0.5 rounded-full cursor-pointer ${q.questionId === activeQ.questionId ? 'bg-amber-400/20 text-amber-500' : 'bg-bg-elev/50 text-fg-muted hover:bg-bg-elev'}`}
                      >
                        {t('chat.askTab', { n: i + 1 })}
                      </button>
                    ))}
                  </div>
                )}
                <div className="space-y-1">
                  {activeQ.options.map((o, i) => {
                    const checked = activeQDraft.selected.includes(i);
                    return (
                      <label
                        key={i}
                        className={`flex items-start gap-2 p-2 rounded-md cursor-pointer text-xs ${checked ? 'bg-amber-400/10 border border-amber-400/40' : 'hover:bg-bg-elev/40 border border-transparent'}`}
                        onClick={() => setQDrafts(prev => {
                          const cur = prev[activeQ.questionId] ?? { selected: [], free: '' };
                          let selected: number[];
                          if (activeQ.allowMultiple) {
                            selected = checked ? cur.selected.filter(x => x !== i) : [...cur.selected, i];
                          } else {
                            selected = checked ? [] : [i];
                          }
                          return { ...prev, [activeQ.questionId]: { ...cur, selected } };
                        })}
                      >
                        <span className={`w-3.5 h-3.5 mt-px shrink-0 border ${activeQ.allowMultiple ? 'rounded' : 'rounded-full'} flex items-center justify-center ${checked ? 'bg-amber-400 border-amber-400' : 'border-fg-disabled'}`}>
                          {checked && <CheckCircle2 className="w-3 h-3 text-white" />}
                        </span>
                        <span className="flex-1">
                          <span className="text-fg-primary">{o.label}</span>
                          {o.recommended && <span className="ml-1.5 text-[10px] text-amber-400">★ {t('chat.askRecommended')}</span>}
                          {o.description && <span className="block text-[11px] text-fg-muted mt-0.5">{o.description}</span>}
                        </span>
                      </label>
                    );
                  })}
                  {/* 自由补充伪选项：觉得都不对时自己写 */}
                  <div className={`p-2 rounded-md text-xs border ${activeQDraft.free ? 'bg-amber-400/10 border-amber-400/40' : 'border-transparent'}`}>
                    <label className="flex items-center gap-2 text-fg-muted">
                      <PenLine className="w-3.5 h-3.5 shrink-0" />
                      {t('chat.askFreeLabel')}
                    </label>
                    <input
                      value={activeQDraft.free}
                      onChange={e => setQDrafts(prev => ({ ...prev, [activeQ.questionId]: { ...(prev[activeQ.questionId] ?? { selected: [], free: '' }), free: e.target.value } }))}
                      placeholder={t('chat.askFreePlaceholder')}
                      className="mt-1.5 w-full text-xs bg-bg-elev/50 border border-glass-border rounded px-2 py-1.5 outline-none focus:border-brand/50"
                    />
                  </div>
                </div>
                <div className="flex items-center gap-2 mt-2">
                  <Button size="sm" onClick={submitAnswer} disabled={!activeQDraft.free.trim() && activeQDraft.selected.length === 0}>
                    {t('chat.askSubmit')}
                  </Button>
                  <span className="text-[10px] text-fg-muted">{t('chat.askHint')}</span>
                </div>
              </div>
            )}
            {/* 运行中输入选择条：run 执行中发送 → 立即补充（下一步生效）/ 打断并补充（作废当前这一步）/ 排队（终态后自动发送） */}
            {pendingSend && (
              <div className="mb-2 p-2.5 rounded-lg border border-brand/40 bg-brand-soft/30">
                <p className="text-xs text-fg-secondary mb-2 truncate" title={pendingSend.text}>
                  “{pendingSend.text.length > 80 ? pendingSend.text.slice(0, 80) + '…' : pendingSend.text}”
                </p>
                <div className="flex items-center gap-2 flex-wrap">
                  <Button size="sm" disabled={sourceWorkspace !== undefined && (sourceWorkspace ?? '') !== workspaceId} onClick={chooseInject} icon={<Zap className="w-3.5 h-3.5" />}>{t('chat.injectNow')}</Button>
                  <Button size="sm" variant="ghost" disabled={sourceWorkspace !== undefined && (sourceWorkspace ?? '') !== workspaceId} onClick={chooseInterrupt} icon={<Square className="w-3.5 h-3.5" />} title={t('chat.interruptHint')}>{t('chat.injectInterrupt')}</Button>
                  <Button size="sm" variant="ghost" disabled={Boolean(queuedFollowUp)} onClick={() => enqueue(pendingSend)} icon={<Inbox className="w-3.5 h-3.5" />}>{t('chat.injectQueue')}</Button>
                  <Button size="sm" variant="ghost" onClick={cancelPendingSend}>{t('chat.injectCancel')}</Button>
                  <span className="ml-auto text-[11px] text-fg-muted">{t(sourceWorkspace !== undefined && (sourceWorkspace ?? '') !== workspaceId ? 'chat.workspaceMismatch' : 'chat.injectHint')}</span>
                </div>
              </div>
            )}
            {queuedFollowUp && (
              <div className="mb-2 flex gap-2 items-center text-xs text-fg-secondary">
                <Inbox className="w-4 h-4 shrink-0" />
                <span className="flex-1 truncate">{t('chat.queuedWaiting')} · {queuedFollowUp.text}</span>
                <button className="text-brand p-1" onClick={() => {
                  setQueue(prev => prev.filter(m => m !== queuedFollowUp));
                  restoreQueued(queuedFollowUp);
                  focusComposer();
                }}>{t('chat.withdraw')}</button>
              </div>
            )}
            {notice && <p role="status" className="mb-2 text-xs text-fg-secondary">{notice}</p>}
            </div>
            <div className="composer-box">
            <textarea
              ref={composer}
              aria-label={t('chat.compose')}
              aria-controls={slashOpen ? 'composer-choices' : atOpen ? 'file-choices' : undefined}
              aria-activedescendant={slashOpen ? 'choice-' + highlighted : atOpen ? 'file-choice-' + fileIndex : undefined}
              aria-autocomplete="list"
              onBlur={e => {
                if (atOpen && !e.relatedTarget?.closest('#file-choices')) setAtDismissed(true);
                if (!e.relatedTarget?.closest('[aria-controls="composer-choices"], #composer-choices') && slashOpen) {
                  setSlashDismissed(true);
                  setCommandPicker(false);
                }
              }}
              value={goal}
              onChange={e => {
                setGoal(e.target.value);
                setPending(null);
                setCommandPicker(false);
                setOptimizer(null);
                setSlashDismissed(false);
                setAtDismissed(false);
              }}
              onKeyDown={e => {
                // @ 文件引用弹窗（与斜杠弹窗互斥 — 触发条件不同天然互斥）
                if (atOpen && !e.nativeEvent.isComposing) {
                  if (e.key === 'ArrowDown') { e.preventDefault(); setAtIndex(i => (i + 1) % atMatches.length); return; }
                  if (e.key === 'ArrowUp') { e.preventDefault(); setAtIndex(i => (i - 1 + atMatches.length) % atMatches.length); return; }
                  if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) { e.preventDefault(); pickAt(atMatches[fileIndex].rel); return; }
                  if (e.key === 'Escape') { e.preventDefault(); setAtDismissed(true); return; }
                }
                // 斜杠弹窗激活时的键盘交互（IME 组合态不拦截）
                if (slashOpen && !e.nativeEvent.isComposing) {
                  if (e.key === 'ArrowDown') { e.preventDefault(); setSlashIndex(i => (i + 1) % slashMatches.length); return; }
                  if (e.key === 'ArrowUp') { e.preventDefault(); setSlashIndex(i => (i - 1 + slashMatches.length) % slashMatches.length); return; }
                  if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) { e.preventDefault(); pickSlash(slashMatches[highlighted]); return; }
                  if (e.key === 'Escape') { e.preventDefault(); setCommandPicker(false); setSlashDismissed(true); return; }
                }
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); submit(); }
              }}
              placeholder={t(automation ? 'chat.goalPlaceholderAutomation' : activeRunId ? 'chat.addMore' : 'chat.goalPlaceholder')}
              rows={2}
              className="chat-input w-full resize-none"
            />
            <div className="composer-tools">
              <input ref={filePicker} type="file" multiple hidden onChange={e => { void handleUpload(Array.from(e.target.files ?? [])); e.target.value = ''; }} />
              <button className="chat-icon add-file" disabled={uploading} onClick={() => filePicker.current?.click()} aria-label={t('chat.file')}
                title={t(uploading ? 'chat.uploading' : workspaceId ? 'chat.uploadToWorkspace' : 'chat.uploadNeedWorkspaceFirst')}>
                {uploading ? <Loader2 className="w-[18px] h-[18px] animate-spin" /> : <Plus size={21} />}
              </button>
              {commands.length + skills.length > 0 && <button className="choose-skill" aria-controls="composer-choices" title={t('chat.commands')} aria-label={t('chat.commands')} aria-expanded={slashOpen} onClick={() => {
                setCommandPicker(!slashOpen); setSlashDismissed(slashOpen); setAtDismissed(true); setOptimizer(null); focusComposer();
              }}><Slash size={13} />{t('chat.skillButton')}</button>}
              <details className="pop-menu composer-options" key={currentSessionId}
                onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) e.currentTarget.open = false; }}
                onKeyDown={e => { if (e.key === 'Escape') e.currentTarget.open = false; }}>
                <summary aria-label={t('chat.moreOptions')} title={t('chat.moreOptions')}><SlidersHorizontal size={16} />
                  {answerMode === 'quick' && <span>{t('chat.answerMode.badge')}</span>}
                </summary>
                <div>
                  {workspaceId && wsFiles.length > 0 && <button className="chat-icon" title={t('chat.reference')} aria-label={t('chat.reference')} onClick={() => {
                    setGoal(goal + (goal && !goal.endsWith(' ') ? ' @' : '@')); setAtDismissed(false); setCommandPicker(false); setOptimizer(null); focusComposer();
                  }}><AtSign size={16} />{t('chat.reference')}</button>}
                  <button onClick={runOptimize} disabled={submitting || !goal.trim() || optimizer?.loading}
                    className="chat-icon" title={t('chat.optimizeButtonTitle')} aria-label={t('chat.optimize')}>
                    {optimizer?.loading ? <Loader2 className="w-4 h-4 animate-spin" /> : <Wand2 size={16} />}{t('chat.optimize')}
                  </button>
                  {visible && <AnswerModePicker value={answerMode} onChange={setAnswerMode} />}
                  {visible && <ModelPicker onNeedsSetup={setNeedsSetup} />}
                  {runExecuting && activeRunId && <RunModelSwitch runId={activeRunId} onNote={setInjectNote} />}
                  <Link to="/settings?section=workspaces"><ShieldCheck size={16} />{t('chat.globalShortcut')}</Link>
                  <Link to="/skills"><ListTodo size={16} />{t('chat.openSkills')}</Link>
                </div>
              </details>
              <span className="flex-1" />
              {runExecuting && !automation && !queuedFollowUp && !pendingSend &&
                <button className="queue-button" disabled={!goal.trim() || submitting || uploading} onClick={() => submit(true)}>{t('chat.readyToSend')}</button>}
              <button onClick={() => submit()} title={t('chat.send')} aria-label={t('chat.send')} disabled={!goal.trim() || submitting || uploading || unreadable} className="send-button">
                {submitting ? <Loader2 className="w-4 h-4 animate-spin" /> : <ArrowUp className="w-5 h-5" strokeWidth={2.4} />}
              </button>
            </div>
            </div>
          </div>
            {!activeRunId && !threadFailed && !targetUnavailable && <div className="welcome-actions">
              {!goal && <>
                <button onClick={() => { setGoal(t('chat.notesSeed')); focusComposer(); }}><NotebookText />{t('chat.exampleSummarize')}</button>
                <button onClick={() => { setGoal(t('chat.compareSeed')); focusComposer(); }}><Copy />{t('chat.exampleWorkspaceFiles')}</button>
                <button onClick={() => { setGoal(t('chat.outlineSeed')); focusComposer(); }}><List />{t('chat.exampleOutline')}</button>
              </>}
            </div>}
        </div>

        {uploadChoice.length > 0 && !wsModal.open && <AssistantDialog title={t('chat.uploadNeedWorkspace')}
          close={() => setUploadChoice([])} footer={<button className="soft-action" onClick={() => setUploadChoice([])}>{t('chat.cancel')}</button>}>
          <div className="upload-choice">
            <p>{uploadChoice.map(f => f.name).join(' · ')}</p>
            {workspaces.filter(w => w.permission !== 'readonly').map(w => (
              <button key={w.id} data-upload-to={w.id} onClick={() => {
                setWorkspaceId(w.id);
                void handleUpload(uploadChoice, w.id);
              }}><FolderOpen size={18} />{w.name}<span>{t('chat.uploadHere')}</span></button>
            ))}
            <button onClick={newWorkspace}>{t('chat.newWorkspaceOption')}</button>
          </div>
        </AssistantDialog>}
        {/* 新建工作区弹窗 */}
        {wsModal.open && <AssistantDialog
          close={() => setWsModal(m => ({ ...m, open: false }))}
          title={t('chat.newWorkspaceTitle')}
          footer={
            <>
              <Button variant="ghost" onClick={() => setWsModal(m => ({ ...m, open: false }))}>{t('chat.cancel')}</Button>
              <Button onClick={handleCreateWorkspace} disabled={!wsModal.name.trim() || !wsModal.dir.trim()}>{t('chat.createAndUse')}</Button>
            </>
          }
        >
          <div className="space-y-3 text-sm">
            <div>
              <label className="block text-xs text-fg-muted mb-1">{t('chat.nameLabel')}</label>
              <Input value={wsModal.name} onChange={e => setWsModal(m => ({ ...m, name: e.target.value }))} placeholder={t('chat.workspaceNamePlaceholder')} />
            </div>
            <div>
              <label className="block text-xs text-fg-muted mb-1">{t('chat.workspaceDirLabel')}</label>
              <Input value={wsModal.dir} onChange={e => setWsModal(m => ({ ...m, dir: e.target.value }))} placeholder={t('chat.workspacePath')} />
              <p className="text-[10px] text-fg-muted mt-1">{t('chat.workspaceDirHint')}</p>
            </div>
            <div>
              <label className="block text-xs text-fg-muted mb-1">{t('chat.permissionLabel')}</label>
              <Select aria-label={t('chat.permissionLabel')} value={wsModal.permission} onChange={e => setWsModal(m => ({ ...m, permission: e.target.value }))}>
                <option value="ask">{t(autoFiles ? 'chat.autoGlobal' : 'chat.permAskFull')}</option>
                <option value="readonly" disabled={!!uploadChoice.length}>{t('chat.permReadonly')}</option>
                <option value="auto">{t('chat.permAutoFull')}</option>
              </Select>
            </div>
            {wsModal.error && <p className="text-xs text-status-danger">{wsModal.error}</p>}
          </div>
        </AssistantDialog>}
      </div>
        </div>}
      </main>
    </div>
  );
}

/**
 * 执行过程区块（深度思考式）：liveView 提供时 = 活跃 run 直播（终态自动折叠）；
 * 否则 = 历史轮次，首次展开时从 API 拉事件回放。
 */
function ProcessSection({
  runId,
  liveView,
  actions,
  children,
}: {
  runId?: string;
  liveView?: ReturnType<typeof deriveRunView>;
  actions?: ReactNode;
  children?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [loaded, setLoaded] = useState<RunEventItem[] | null>(null);
  const [eventError, setEventError] = useState(false);
  const [retry, setRetry] = useState(0);
  /** 正在看全文的那条证据（结果太长、全文存在证据库里的那次工具调用） */
  const [evidence, setEvidence] = useState<{ id: string; chars: number } | null>(null);
  const { t } = useI18n();

  useEffect(() => {
    if (!open || liveView || loaded || !runId) return;
    let cancelled = false;
    setEventError(false);
    api.getRun(runId).then((d: any) => {
      if (!cancelled) setLoaded(d.events ?? []);
    }).catch(() => { if (!cancelled) setEventError(true); });
    return () => { cancelled = true; };
  }, [open, runId, liveView, loaded, retry]);

  const isTerminal = Boolean(liveView?.runStatus && ['completed', 'failed', 'cancelled'].includes(liveView.runStatus));
  const prevTerminal = useRef(false);
  useEffect(() => {
    if (isTerminal && !prevTerminal.current) setOpen(false);
    prevTerminal.current = isTerminal;
  }, [isTerminal]);

  const v = useMemo(() => liveView ?? (loaded && deriveRunView(loaded)), [liveView, loaded]);
  return (
    <div className="process-section">
      <div className="turn-actions">
        <button className="process-toggle" aria-expanded={open} onClick={() => setOpen(o => !o)}>
          <ChevronDown size={17} />{t(liveView && !isTerminal ? 'chat.viewProcess' : 'chat.executionProcess')}
        </button>
        {actions}
      </div>
      <Fold open={open}>
        <div className="px-3 pb-3 space-y-2 max-h-[min(45dvh,480px)] overflow-y-auto">
          {children}
          {eventError && <div role="alert" className="work-error">{t('chat.eventsFailed')}<button onClick={() => setRetry(n => n + 1)}>{t('tasks.retry')}</button></div>}
          {!v && !eventError && <p className="text-xs text-fg-muted py-2">{t('chat.loadingEvents')}</p>}
          {runId && (!liveView || isTerminal) && <Link className="inline-flex items-center gap-1.5 text-xs text-brand hover:underline"
            to={'/time-travel?' + new URLSearchParams({ run: runId })}>
            <GitBranch className="w-3.5 h-3.5" />{t('chat.openTimeline')}
          </Link>}
          {v && <ExecutionLogView todos={v.todos} toolCards={v.toolCards} onOpenEvidence={runId ? e => setEvidence({ id: e.evidenceId, chars: e.chars }) : undefined} />}
          {loaded?.filter(e => e.type === 'loop.progress_report' && e.payload.text).map(e =>
            <ProgressNote key={e.eventId} label={t('chat.interim')} text={e.payload.text} />)}
        </div>
      {evidence && runId && <EvidencePreview runId={runId} evidence={evidence} onClose={() => setEvidence(null)} />}
      </Fold>
    </div>
  );
}

/**
 * 等待可见（2026-11-24 性能体检落地）：推理模型先思考后下笔——实测从发出任务到看见第一个字
 * 中位 14.8 秒、p90 49 秒，此前这段时间界面上只有一个转圈。现在显示"思考中 · N 秒"，
 * 模型输出思考过程时把它直播出来（默认只露最后一截，可展开）。
 */
function ThinkingIndicator({ since, reasoning, rateLimit }: { since: number; reasoning: ReasoningLive | null; rateLimit?: RateLimitNotice | null }) {
  const { t } = useI18n();
  const [now, setNow] = useState(Date.now());
  const [expanded, setExpanded] = useState(false);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  // 换了一步（上一步的思考不必继续展开）
  useEffect(() => { setExpanded(false); }, [reasoning?.step]);

  const seconds = Math.max(0, Math.round((now - since) / 1000));
  const text = reasoning?.text ?? '';
  // 限流提示里的时长（"约 20 秒" / "500 毫秒"）：中英各自的写法在字典里
  const duration = (ms: number) =>
    ms < 1000 ? t('chat.durationMs', { n: ms }) : ms < 60_000 ? t('chat.durationSec', { n: Math.round(ms / 1000) }) : t('chat.durationMin', { n: Math.round(ms / 60_000) });
  // SDK 自己在重试时不知道是第几次、等多久——那就不说，只说服务端讲的恢复时间
  const whenOf = (n: RateLimitNotice) =>
    n.retryAfterMs !== undefined ? t('chat.rateLimitedRecover', { time: duration(n.retryAfterMs) }) : t('chat.rateLimitedUnknown');
  const rateLimitLine = rateLimit
    ? rateLimit.by === 'sdk'
      ? t('chat.rateLimitedSdk', { when: whenOf(rateLimit) })
      : t('chat.rateLimited', { when: whenOf(rateLimit), attempt: rateLimit.attempt ?? 0, delay: duration(rateLimit.delayMs ?? 0) })
    : null;
  return (
    <div className="flex justify-start">
      <div className="max-w-[85%] chat-bubble-ai text-xs leading-relaxed text-fg-secondary">
        <p className="flex items-center gap-2 flex-wrap">
          <span className="animate-pulse text-status-info" aria-hidden>●</span>
          <span data-testid="thinking-timer">{t('chat.thinkingTimer', { sec: seconds })}</span>
          {text && (
            <button
              className="underline decoration-dotted cursor-pointer text-fg-muted hover:text-fg-primary"
              aria-expanded={expanded}
              onClick={() => setExpanded(v => !v)}
            >
              {t(expanded ? 'chat.reasoningHide' : 'chat.reasoningShow')}
            </button>
          )}
        </p>
        {rateLimitLine && (
          <p data-testid="rate-limit-notice" className="mt-1 text-status-warn">{rateLimitLine}</p>
        )}
        {text && !expanded && (
          <p className="mt-1 text-fg-muted whitespace-pre-wrap break-words line-clamp-2">{text.slice(-160)}</p>
        )}
        <Fold open={!!text && expanded}>
          <div className="mt-2">
            <pre className="max-h-48 overflow-y-auto whitespace-pre-wrap break-words text-[11px] font-mono text-fg-secondary bg-bg-panel/60 rounded-lg p-3 border border-glass-border">{text}</pre>
            <p className="mt-1 text-[11px] text-fg-muted">{t('chat.reasoningHint')}</p>
          </div>
        </Fold>
      </div>
    </div>
  );
}

/** 已发送消息的附件标记（只读、弱化样式 — 告诉用户文件跟着哪条消息走了） */
function SentAttachments({ names, preview }: { names?: string[]; preview: (name: string) => void }) {
  if (!names || names.length === 0) return null;
  return (
    <div className="flex justify-end">
      <div className="sent-attachments">
        {names.map(name => (
          <button key={name} onClick={() => preview(name)}
            className="inline-flex items-center gap-1 px-2 py-1 rounded-full text-xs text-fg-secondary bg-bg-panel hover:text-brand cursor-pointer break-all">
            <FileText size={16} /> {name}
          </button>
        ))}
      </div>
    </div>
  );
}


function statusLabel(s: string): string {
  return ({ created: 'chat.statusCreated', running: 'chat.statusRunning', waiting_human: 'chat.statusWaitingApproval', completed: 'chat.statusCompleted', failed: 'chat.statusFailed', cancelled: 'chat.statusCancelled' } as Record<string, string>)[s] ?? s;
}


/**
 * 任务中途补充（2026-12-30，用户反馈：补充确实成功了，回答也覆盖了，但界面上看不出来）。
 * 每条补充在对话里留一个常驻的用户侧气泡：写的话 + 送达状态（已送达 / 等待下一步 / 没送达）。
 * 数据全来自事件（收下 run.user_input_received、送达回执 run.user_input_injected、没送达 run.user_input_undelivered）。
 */
function MidRunInputs({ events }: { events: RunEventItem[] }) {
  const { t } = useI18n();
  const items = useMemo(() => deriveMidRunInputs(events), [events]);
  if (items.length === 0) return null;
  return (
    <div data-testid="mid-run-inputs" className="space-y-1.5">
      {items.map(item => (
        <div key={item.inputId} className="flex justify-end" data-delivered={item.delivered}>
          <div className="max-w-[80%] rounded-3xl px-4 py-2 text-xs border border-brand/30 bg-brand-soft/20">
            <p className="text-[10px] text-brand flex flex-wrap items-center gap-x-1">
              <Zap className="w-3 h-3" />
              <span>{t('chat.midRunInputTitle')}</span>
              <span className={item.delivered === 'yes' ? 'text-status-success' : item.delivered === 'no' ? 'text-status-warn' : 'text-fg-muted'}>
                · {t(item.delivered === 'yes' ? 'chat.midRunDelivered' : item.delivered === 'no' ? 'chat.midRunUndelivered' : 'chat.midRunPending')}
              </span>
            </p>
            <p className="mt-0.5 whitespace-pre-wrap break-words text-fg-primary">{item.content ?? t('chat.midRunNoContent')}</p>
          </div>
        </div>
      ))}
    </div>
  );
}

/**
 * 没送达的用户补充（2026-12-25）。服务端在任务收尾 / 重启收尸时发 run.user_input_undelivered（只列编号）；
 * 正文去"收下"的事件里取。开关关掉或更早的事件被淘汰时没有正文——那就只提示、不给"放回"按钮。
 */
function UndeliveredInputs({ events, onRestore }: { events: RunEventItem[]; onRestore?: (text: string) => void }) {
  const { t } = useI18n();
  const lost = useMemo(() => deriveUndeliveredInputs(events), [events]);
  if (lost.length === 0) return null;
  return (
    <div data-testid="input-undelivered" className="chat-bubble-ai text-xs leading-relaxed">
      <p className="font-medium text-status-warn">{t('chat.inputUndeliveredTitle', { n: lost.length })}</p>
      <p className="mt-1 text-fg-muted">{t('chat.inputUndeliveredHint')}</p>
      <ul className="mt-2 space-y-1.5">
        {lost.map(item => (
          <li key={item.inputId} className="flex items-start gap-2">
            <span className="flex-1 min-w-0 whitespace-pre-wrap break-words text-fg-primary">{item.content ?? t('chat.inputUndeliveredNoContent')}</span>
            {item.content !== undefined && onRestore && (
              <button
                type="button"
                className="shrink-0 underline decoration-dotted text-brand hover:text-brand-strong cursor-pointer"
                onClick={() => onRestore(item.content!)}
              >
                {t('chat.inputUndeliveredRestore')}
              </button>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * 复盘留痕（2026-12-25）：任务跑完后，模型看过这次的过程、决定不改（服务端事件 evolution.no_change）。
 * 写明是哪个阶段、为什么不改——以前这种情况什么都不显示，用户分不清"这次没什么可学的"和"有问题、但证据不支持改"。
 */
function EvolutionNotes({ events }: { events: RunEventItem[] }) {
  const { t } = useI18n();
  const notes = useMemo(() => deriveEvolutionNotes(events), [events]);
  if (notes.length === 0) return null;
  return (
    <div data-testid="evo-no-change" className="chat-bubble-ai text-xs leading-relaxed">
      <p className="font-medium text-fg-secondary">{t('chat.evoNoChange.title')}</p>
      <ul className="mt-2 space-y-1.5">
        {notes.map((n, i) => (
          <li key={i}>
            {n.outcome === 'invalid'
              ? t('chat.evoNoChange.invalid', { note: n.note })
              : t(`chat.evoNoChange.${n.stage}`, n.stage === 'skill_revision' ? { skill: n.skillName ?? '—' } : {})}
            {n.outcome === 'skip' && n.note && (
              <span className="block mt-0.5 text-fg-muted">{t('chat.evoNoChange.byModel', { note: n.note })}</span>
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

function CurrentProgress({ view, file }: { view: ReturnType<typeof deriveRunView>; file?: string }) {
  const { t } = useI18n();
  const todo = view.todos.find(td => td.status === 'in_progress');
  const running = view.toolCards.find(card => card.status === 'running');
  const done = view.todos.filter(td => td.status === 'completed').length;
  const label = file ? t('chat.writingFile', { file }) : todo?.content || (running ? describeAction(running, t).text : t('chat.simpleProgress'));
  return <div className="run-current">
    <p>{label}</p>
    {view.todos.length ? <progress aria-label={label} max={view.todos.length} value={done} /> : <div className="indeterminate" />}
  </div>;
}

function TurnIdentity({ status, checking, endReason }: { status?: string | null; checking?: boolean; endReason?: string | null }) {
  const { t } = useI18n();
  const incomplete = status === 'completed' && endReason && endReason !== 'final_answer';
  const complete = status === 'completed' && !incomplete;
  return <>
    <div className="turn-identity" data-state={checking ? 'waiting' : incomplete ? 'partial' : complete ? 'done' : status || 'running'}>
      <img src="/coral-branch.svg" alt="" /><strong>CORAL</strong>
      <span role="status">{complete ? <CheckCircle2 size={16} /> : !checking && !status && <i aria-hidden="true" />}
        {t(checking ? 'chat.needsInput' : endReason === 'write_declined' ? 'chat.writeDeclined' : incomplete ? 'chat.partial' : status ? statusLabel(status) : 'chat.inProgress')}
      </span>
    </div>
    {endReason === 'write_declined' && <p className="delivery-warning">{t('chat.declinedNotice')}</p>}
    {endReason === 'delivery_missing' && <p role="alert" className="delivery-warning">{t('chat.deliveryMissing')}</p>}
    {endReason === 'verification_failed' && <p role="alert" className="delivery-warning">{t('chat.verifyFailed')}</p>}
  </>;
}

function RunLiveView({
  runId,
  onEdit,
  delivery,
  checking,
  controls,
  allowReuse,
  goal,
  attachments,
  preview,
  branch,
  view,
  events,
  streamingText,
  replay,
  fullFinal,
  artifacts,
  thinking,
  rateLimit,
  reasoning,
  onDecide,
  onContinue,
  onRestoreInput,
}: {
  runId: string;
  onEdit?: (text: string) => Promise<void>;
  delivery: ReactNode;
  controls: ReactNode;
  allowReuse: boolean;
  checking: boolean;
  goal: string;
  attachments?: string[];
  preview: (name: string) => void;
  branch?: Branch;
  view: ReturnType<typeof deriveRunView>;
  events: RunEventItem[];
  streamingText: string;
  replay: boolean;
  fullFinal: string | null;
  artifacts?: Array<{ name: string; rel: string; action?: string }>;
  /** 模型调用在途（思考计时）；null = 不在思考 / 已终态 */
  thinking?: { since: number; step: number } | null;
  /** 主循环正卡在模型限流的重试上；null = 没有 */
  rateLimit?: RateLimitNotice | null;
  /** 当前这一步的思考过程直播；没有（模型不输出思考过程）或不是同一步时为 null */
  reasoning?: ReasoningLive | null;
  onDecide: (approvalId: string, approved: boolean, reason?: string) => Promise<void>;
  onContinue?: () => void;
  /** 把一条没送达的补充放回输入框；不给（自动化会话）就没有这个按钮 */
  onRestoreInput?: (text: string) => void;
}) {
  const [openCards, setOpenCards] = useState<Set<string>>(new Set());
  const { t } = useI18n();
  const toggle = (id: string) => setOpenCards(prev => {
    const next = new Set(prev);
    next.has(id) ? next.delete(id) : next.add(id);
    return next;
  });

  const created = events.find(e => e.type === 'run.created')?.payload;
  const follow = created?.followUp;
  const reports = events.filter(e => e.type === 'loop.progress_report' && e.payload.text);
  const paused = view.runStatus === 'cancelled' && view.endReason !== 'time_limit';
  const draft = fullFinal && fullFinal.length >= streamingText.length ? fullFinal : streamingText;
  // 完成事件只带前 500 字。在会话全文拉取成功前不显示可复制的截断版。
  const waitingForAnswer = !fullFinal && view.finalContent?.length === 500;
  const final = fullFinal || (waitingForAnswer ? null : view.finalContent);
  const partial = Boolean(view.endReason && view.endReason !== 'final_answer');
  // 终态到全文之间保留原文和滚动高度，避免长回答突然缩成一行而重新跟到底部。
  const file = (!view.runStatus || waitingForAnswer) && events.find(e => e.type === 'run.started')?.payload.requestedFile;
  const start = file ? streamingText.search(/^ {0,3}(?:\x60{3,}|~{3,}|<!doctype\s+html|<(?:html|svg)\b)/im) : -1;
  const body = view.runStatus && final ? deliveredText(final, artifacts, t('chat.delivered'))
    : start >= 0 ? streamingText.slice(0, start).trimEnd() : streamingText;

  // 失败原因归类成人话：用户先看到"额度用完了"，原始报错另起一行（认不出的原样显示）
  const failureClass = view.runStatus === 'failed' ? classifyRunError(view.runError) : null;
  // 这几类失败是"外部条件"造成的，续接有意义（配额恢复 / 网络恢复 / 服务重启之后）
  const continueAfterFailure = failureClass === 'quota' || failureClass === 'network' || failureClass === 'timeout' || failureClass === 'interrupted';

  return (
    <div className="live-turn" data-turn={runId}>
      <BranchSource run={branch} />
      <PromptBubble goal={goal} save={onEdit} attachments={<SentAttachments names={attachments} preview={preview} />} />
      <MidRunInputs events={events} />
      {follow && <p className="revision-note">{t(follow === 'revise' ? 'chat.revision' : 'chat.resuming')}
        {follow === 'revise' && created.forkFrom &&
          <Link to={'/chat?' + new URLSearchParams({ run: created.forkFrom })}>{t('chat.previousVersion')}</Link>}
      </p>}
      <TurnIdentity status={view.runStatus} checking={checking} endReason={view.endReason} />
      {view.toolCards.some(card => card.status === 'unknown') && <p className="work-error">{t('chat.risky')}</p>}
      {/* 失败原因（服务重启被中断 / 原地打转被终止 / 模型报错 — 原因都在这个事件的 error 里） */}
      {view.runError && (
        <div className="text-xs text-status-danger whitespace-pre-wrap break-words">
          <p>{t('chat.failedReason', { reason: failureClass ? t(`chat.fail.${failureClass}`) : view.runError })}</p>
          {failureClass && <p className="text-[11px] text-fg-muted mt-0.5">{view.runError}</p>}
          {continueAfterFailure && onContinue && (
            <Button size="sm" variant="secondary" className="mt-2" onClick={onContinue}>{t('chat.continueRun')}</Button>
          )}
        </div>
      )}
      {/* 没送达的用户补充（2026-12-25）：任务中断或结束时，收下了却没交给模型的话——列出来，能放回输入框 */}
      <UndeliveredInputs events={events} onRestore={onRestoreInput} />
      {/* 复盘留痕：任务跑完后模型看过、决定不改 */}
      <EvolutionNotes events={events} />
      {!view.runStatus && !checking && <CurrentProgress view={view} file={start >= 0 ? file : undefined} />}
      {reports.map(e => <ProgressNote key={e.eventId + (view.runStatus ?? 'live')} text={e.payload.text}
        label={t('chat.interim')} expanded={!view.runStatus} />)}

      {rateLimit && thinking && !view.runStatus && <ThinkingIndicator since={thinking.since} reasoning={null} rateLimit={rateLimit} />}
      {/* 审批卡片 */}
      {view.pendingApprovals.map(a => (
        <ReviewCard key={a.approvalId} a={a} onDecide={onDecide} />
      ))}

      {/* 最终回答 */}
      {paused && (
        <div className="space-y-2">
          <p role="status" className="text-sm text-fg-secondary">{t(draft ? 'chat.paused' : 'chat.pausedEmpty')}</p>
          {draft && <div className="chat-bubble-ai"><Markdown text={draft} /></div>}
          {onContinue && <Button size="sm" onClick={onContinue}>{t('chat.continueRun')}</Button>}
        </div>
      )}
      {!paused && (body || partial || waitingForAnswer) && (
        <div className="flex justify-start">
          <div className="min-w-0 w-full chat-bubble-ai text-sm leading-relaxed">
            {view.runStatus && <p role="status" className={waitingForAnswer ? "text-xs text-fg-muted" : "sr-only"}>
              {t(waitingForAnswer ? 'chat.pendingFullAnswer' : view.endReason === 'final_answer' && final ? 'chat.finalAnswer' : 'chat.partial')}
            </p>}
            {body && <Markdown text={body} streaming={!view.runStatus} replay={replay} />}
            {view.runStatus && final && <ReplyActions key={runId} runId={runId} text={final} />}
            {view.endReason === 'budget_exceeded' && (
              <div className="mt-2 flex items-center gap-2">
                <p className="text-xs text-status-warn">{t('chat.budgetExceeded')}</p>
                {onContinue && (
                  <Button size="sm" variant="secondary" onClick={onContinue}>{t('chat.continueRun')}</Button>
                )}
              </div>
            )}
            {view.endReason === 'stalled' && (
              <div className="mt-2 flex items-center gap-2">
                <p className="text-xs text-status-warn">{t('chat.stalledNote')}</p>
                {onContinue && (
                  <Button size="sm" variant="secondary" onClick={onContinue}>{t('chat.continueRun')}</Button>
                )}
              </div>
            )}
            {view.endReason === 'network_down' && (
              <div className="mt-2 flex items-center gap-2 flex-wrap">
                <p className="text-xs text-status-warn">{t('chat.networkDownNote')}</p>
                {onContinue && (
                  <Button size="sm" variant="secondary" onClick={onContinue}>{t('chat.continueRun')}</Button>
                )}
              </div>
            )}
            {view.endReason === 'time_limit' && (
              <p className="mt-2 text-xs text-status-warn">{t('chat.timeLimitExceeded')}</p>
            )}
            {/* 结果可信度：抓取失败较多时在回答旁提醒（网络层失败 ≥5 次的评测题正确率比零失败的低约 10 个百分点） */}
            {view.runStatus === 'completed' && view.endReason === 'final_answer' && view.fetchFailures.total >= FETCH_FAILURE_WARN_AT && (
              <p className="mt-2 text-xs text-status-warn">
                {t('chat.fetchFailuresNote', { n: view.fetchFailures.total, net: view.fetchFailures.network })}
              </p>
            )}
          </div>
        </div>
      )}

      {delivery}
      <ProcessSection runId={runId} liveView={view} actions={view.runStatus === 'completed' && !partial && allowReuse && final
        ? <ReuseActions goal={created?.taskGoal || goal} /> : controls}>
        {thinking && !view.runStatus && !checking && !rateLimit && <ThinkingIndicator since={thinking.since} reasoning={reasoning ?? null} rateLimit={null} />}
      </ProcessSection>
    </div>
  );
}
