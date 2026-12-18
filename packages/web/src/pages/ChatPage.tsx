import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Bot, Send, FolderOpen, CheckCircle2, XCircle, Loader2, ChevronDown, ChevronRight,
  Plus, History, Square, Wrench, ShieldAlert, ListTodo, Upload, Type, Trash2, MessageSquare,
  FolderPlus, Activity, ChevronDown as ChevronDownIcon, GitBranch, Database, Coins, FileText, Download, Wand2, Zap, Inbox, HelpCircle, PenLine, ShieldCheck,
} from 'lucide-react';
import { api } from '../api/client';
import { Button, Card, Tag, Textarea, Select, EmptyState, Modal, Input } from '../components/ui';
import { ExecutionLogView } from '../components/ExecutionLog';
import {
  useRunStream, deriveRunView, deriveThinking, appendReasoning, classifyRunError,
  FETCH_FAILURE_WARN_AT, type ReasoningLive, type RunEventItem,
} from '../hooks/useRunStream';
import { pickAutoSession, sessionForNewMessage, isAutomationSession } from '../hooks/session-select';
import { useI18n } from '../i18n';

/**
 * M1-8：Chat 页升级 — 真 agent 会话。
 *  · 提交 → POST /api/runs（带 sessionId / workspaceId）→ 事件流内联直播
 *  · 工具调用卡片（输入/结果可展开）、todo checklist、审批 diff 卡片
 *  · 左侧：历史会话（runs 按 sessionId 分组）
 */

interface SessionItem {
  sessionId: string | null;
  /** 自动化会话（评测 / 基准）：由服务端标记，打开页面时不自动选中 */
  automation?: boolean;
  runs: Array<{ id: string; goal: string; status: string; createdAt: string; parentId?: string | null }>;
}

interface Workspace {
  id: string;
  name: string;
  permission: string;
}

interface ChatMessageDraft {
  text: string;
  runId: string | null;
  request: Parameters<typeof api.createRun>[0] & { sessionId: string };
  attachments: string[];
  references: string[];
}

function hasRunEnded(events: RunEventItem[], runId: string | null) {
  return events.some(e => e.runId === runId && ['run.completed', 'run.failed', 'run.cancelled'].includes(e.type));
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
    if (!sent.current && hasRunEnded(events, runId)) {
      sent.current = true;
      onFinish();
    }
  }, [events, runId, onFinish]);
  return null;
}

export default function ChatPage() {
  const navigate = useNavigate();
  const { t } = useI18n();
  const [goal, setGoal] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [activeRunId, setActiveRunId] = useState<string | null>(null);
  const [currentSessionId, setCurrentSessionId] = useState<string | null>(null);
  const selection = useRef({ sessionId: currentSessionId, runId: activeRunId });
  selection.current = { sessionId: currentSessionId, runId: activeRunId };
  const [sessions, setSessions] = useState<SessionItem[]>([]);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  // 工作区选择持久化：刷新/重开浏览器不丢（存在性在列表加载后校验）
  const [workspaceId, setWorkspaceId] = useState<string>(() => localStorage.getItem('coral.workspaceId') ?? '');
  const [wsModal, setWsModal] = useState<{ open: boolean; name: string; dir: string; permission: string; error: string }>({ open: false, name: '', dir: '', permission: 'ask', error: '' });
  // 附件暂存（staging）语义：uploadedFiles 只代表"将随下一条消息发送"的文件 —
  // 发送成功即消耗并转移到对应消息上（runAttachments 供线程展示），不再跨轮累积注入。
  const [uploadedFiles, setUploadedFiles] = useState<string[]>([]);
  const [runAttachments, setRunAttachments] = useState<Record<string, string[]>>({});
  // 最终回答全文（run.completed 事件只带 500 字预览，终态后从详情拉全文）
  const [fullFinal, setFullFinal] = useState<string | null>(null);
  // 上下文用量（用量指示器）
  const [ctxUsage, setCtxUsage] = useState<{ contextChars: number; contextMax: number; messageCount: number; sessionContext: { fileCount: number; keyPointCount: number; totalChars: number } | null } | null>(null);
  // 会话线程：当前会话全部 run（时间升序，含 final_content）— ChatGPT 式连续对话视图
  const [sessionRuns, setSessionRuns] = useState<Array<{ id: string; goal: string; final_content?: string | null; created_at: string; parent_run_id?: string | null; fork_from_seq?: number | null; inherited?: Array<{ goal: string; answer: string }> }>>([]);
  const bottomRef = useRef<HTMLDivElement | null>(null);

  // 斜杠命令弹窗：输入以 "/" 开头（命令词阶段，未空格）时展示匹配命令，
  // 输入即过滤；↑↓ 选择、Tab/Enter 补全、Esc 关闭（改动后重开）
  const [slashCommands, setSlashCommands] = useState<Array<{ name: string; description: string; argumentHint?: string }>>([]);
  const [slashIndex, setSlashIndex] = useState(0);
  const [slashDismissed, setSlashDismissed] = useState(false);
  useEffect(() => {
    api.commands().then(r => setSlashCommands(r.items ?? [])).catch(() => {});
  }, []);
  const slashQuery = goal.startsWith('/') && !goal.includes(' ') ? goal.slice(1).toLowerCase() : null;
  const slashMatches = useMemo(() => {
    if (slashQuery === null || slashDismissed) return [];
    const q = slashQuery;
    return slashCommands
      .filter(c => !q || c.name.startsWith(q) || c.name.includes(q) || c.description.toLowerCase().includes(q))
      .slice(0, 6);
  }, [slashQuery, slashCommands, slashDismissed]);
  const slashOpen = slashMatches.length > 0 && slashQuery !== null;
  useEffect(() => { setSlashIndex(0); }, [slashQuery]);
  const pickSlash = (name: string) => {
    setGoal(`/${name} `);
    setSlashDismissed(false);
    // 焦点回输入框（点击选择后继续打参数）
    requestAnimationFrame(() => {
      const el = document.querySelector('textarea') as HTMLTextAreaElement | null;
      el?.focus();
    });
  };

  // @ 文件引用：输入出现 "@词"（未空格）时弹工作区文件选择器
  const [wsFiles, setWsFiles] = useState<Array<{ name: string; rel: string; size: number }>>([]);
  const [atIndex, setAtIndex] = useState(0);
  const [atDismissed, setAtDismissed] = useState(false);
  useEffect(() => {
    if (!workspaceId) { setWsFiles([]); return; }
    let cancelled = false;
    api.workspaceFiles(workspaceId).then(d => { if (!cancelled) setWsFiles(d.items ?? []); }).catch(() => {});
    return () => { cancelled = true; };
  }, [workspaceId]);
  // 光标前最后一个 @ 触发词（@ 之后到光标/空格为止）
  const atQuery = useMemo(() => {
    if (atDismissed || wsFiles.length === 0 || !workspaceId) return null;
    const m = goal.match(/@([^\s@]{0,60})$/);
    return m ? m[1].toLowerCase() : null;
  }, [goal, wsFiles, atDismissed, workspaceId]);
  const atMatches = useMemo(() => {
    if (atQuery === null) return [];
    const q = atQuery;
    return wsFiles
      .filter(f => !q || f.rel.toLowerCase().includes(q) || f.name.toLowerCase().includes(q))
      .slice(0, 7);
  }, [atQuery, wsFiles]);
  const atOpen = atMatches.length > 0 && atQuery !== null;
  useEffect(() => { setAtIndex(0); }, [atQuery]);
  const pickAt = (rel: string) => {
    setGoal(g => g.replace(/@([^\s@]*)$/, `@${rel} `));
    setAtDismissed(false);
    requestAnimationFrame(() => {
      const el = document.querySelector('textarea') as HTMLTextAreaElement | null;
      el?.focus();
    });
  };

  // 提示词优化（✨）：把草稿交给模型改写，弹层预览，采用则替换草稿
  const [optimizer, setOptimizer] = useState<{ loading: boolean; original?: string; optimized?: string; error?: string } | null>(null);
  const runOptimize = async () => {
    const text = goal.trim();
    if (!text) { setOptimizer({ loading: false, error: t('chat.optimizeEmptyDraft') }); return; }
    setOptimizer({ loading: true, original: text });
    try {
      const d = await api.optimizePrompt(text);
      setOptimizer({ loading: false, original: text, optimized: d.optimized });
    } catch (err: any) {
      setOptimizer({ loading: false, error: err?.message ?? t('chat.optimizeFailed') });
    }
  };

  // 思考过程直播：只直播不落库的 loop.reasoning 事件走旁路累积（只收主循环、按步重置）
  const [reasoning, setReasoning] = useState<ReasoningLive | null>(null);
  const onTransient = useCallback((ev: any) => {
    if (ev?.type === 'loop.reasoning') setReasoning(cur => appendReasoning(cur, ev));
  }, []);
  const { events, connected } = useRunStream(activeRunId ?? undefined, onTransient);
  const view = useMemo(() => deriveRunView(events), [events]);
  // 模型调用是否在途（"模型思考中 · N 秒"的依据）：只看主循环的最后一条事件
  const thinking = useMemo(() => deriveThinking(events, view.runStatus), [events, view.runStatus]);
  useEffect(() => {
    if (!activeRunId || view.runStatus) setReasoning(null);
  }, [activeRunId, view.runStatus]);

  // token 预算实时消耗（loop.step_started 携带累计值与预算；终态后保留末值）
  const tokenUsage = useMemo(() => {
    const steps = events.filter(e => e.type === 'loop.step_started');
    const last = steps[steps.length - 1]?.payload as { tokensIn?: number; tokensOut?: number; tokenBudget?: number } | undefined;
    if (!last?.tokenBudget) return null;
    return { used: (last.tokensIn ?? 0) + (last.tokensOut ?? 0), budget: last.tokenBudget };
  }, [events]);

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
  const openPreview = async (rel: string) => {
    if (!workspaceId) { setPreview({ open: true, name: rel.split('/').pop(), error: t('chat.previewNoWorkspace') }); return; }
    setPreview({ open: true, loading: true, name: rel.split('/').pop() });
    try {
      const d = await api.previewFile(workspaceId, rel);
      setPreview({ open: true, name: d.name ?? rel.split('/').pop(), kind: d.kind, content: d.content, rawUrl: d.rawUrl, note: d.note });
    } catch (err: any) {
      setPreview({ open: true, name: rel.split('/').pop(), error: err?.message ?? t('chat.previewFailed') });
    }
  };

  // 创新①：流式直播 — 聚合 loop.delta 事件为当前流式文本
  const streamingText = useMemo(() => {
    if (view.runStatus) return ''; // 已终态，finalContent 取代
    const raw = events.filter(e => e.type === 'loop.delta').map(e => e.payload?.delta ?? '').join('');
    // DSML 抑制兜底：退化原文若混入增量，截到第一个标记前（全角/ASCII 双形态）
    let cut = raw.indexOf('<｜');
    const cut2 = raw.indexOf('<<');
    if (cut2 >= 0 && (cut < 0 || cut2 < cut)) cut = cut2;
    return cut >= 0 ? raw.slice(0, cut) : raw;
  }, [events, view.runStatus]);
  const uploading = useRef(false);
  // 拉取最终回答全文（事件只带 500 字预览，终态后从详情拉全文）
  useEffect(() => {
    setFullFinal(null);
    if (!activeRunId || !view.runStatus || !['completed', 'failed', 'cancelled'].includes(view.runStatus)) return;
    let cancelled = false;
    api.getRun(activeRunId).then((d: any) => {
      if (!cancelled && d?.run?.final_content) setFullFinal(d.run.final_content);
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [activeRunId, view.runStatus]);

  const handleCreateWorkspace = async () => {
    setWsModal(m => ({ ...m, error: '' }));
    try {
      const ws = await api.createWorkspace({ name: wsModal.name, dir: wsModal.dir, permission: wsModal.permission });
      setWsModal({ open: false, name: '', dir: '', permission: 'ask', error: '' });
      await loadWorkspaces();
      setWorkspaceId(ws.id);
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

  const handleUpload = async (file: File) => {
    if (!workspaceId || uploading.current) { if (!workspaceId) alert(t('chat.uploadNeedWorkspace')); return; }
    if (file.size > 1024 * 1024) { alert(t('chat.uploadFileTooLarge')); return; }
    uploading.current = true;
    try {
      // 二进制类型走 base64 保真通道（.docx/.xlsx 等）；文本直传
      const binaryExts = /\.(docx|xlsx|pptx|pdf|zip|png|jpe?g|gif|webp|woff2?|ttf|mp3|mp4|sqlite)$/i;
      const isBinary = binaryExts.test(file.name);
      if (isBinary) {
        // 分块 base64（展开运算符对大文件会栈溢出）
        const buf = new Uint8Array(await file.arrayBuffer());
        let b64 = '';
        for (let i = 0; i < buf.length; i += 0x8000) {
          b64 += String.fromCharCode(...buf.subarray(i, i + 0x8000));
        }
        await api.uploadWorkspaceFile(workspaceId, file.name, btoa(b64), 'base64');
      } else {
        await api.uploadWorkspaceFile(workspaceId, file.name, await file.text());
      }
      setUploadedFiles(prev => prev.some(f => f === file.name) ? prev : [...prev, file.name]);
    } catch (err: any) {
      alert(t('chat.uploadFailed', { message: err.message }));
    } finally {
      uploading.current = false;
    }
  };

  // 会话集：fork 出的新会话经 parent_run_id 血缘归入源会话的集合（主题相同 = 一个合集）
  const [collections, setCollections] = useState<Array<{ root: string; sessions: SessionItem[]; topic: string }>>([]);
  const [expandedSets, setExpandedSets] = useState<Set<string>>(new Set()); // 对话集折叠状态
  const loadSessions = useCallback(async (): Promise<SessionItem[]> => {
    try {
      // 只拉有 session_id 的 run（评测等一次性 run 不属于任何会话，不该挤占对话列表——
      // 用户实测：GAIA 评测 107 条 run 把用户全部对话挤出 limit=100 窗口）
      const res = await api.listRuns({ limit: 100, hasSession: true });
      const allRuns = (res.items ?? []).filter((r: any) => r.mode !== 'graph' && r.session_id);
      const bySession = new Map<string, SessionItem>();
      const runSession = new Map<string, string | null>(allRuns.map((r: any) => [r.id, r.session_id]));
      for (const run of allRuns) {
        const key = run.session_id ?? '(未分组)';
        if (!bySession.has(key)) bySession.set(key, { sessionId: run.session_id, runs: [], automation: Boolean(run.automation_session) });
        bySession.get(key)!.runs.push({ id: run.id, goal: run.goal, status: run.status, createdAt: run.created_at, parentId: run.parent_run_id });
      }
      // 血缘求根：会话内任一 run 的 parent 指向别的会话 → 根 = 那个会话的根
      const rootOf = (sid: string | null, seen = new Set<string>()): string => {
        const key = sid ?? '(未分组)';
        if (!sid || seen.has(key)) return key;
        seen.add(key);
        const s = bySession.get(key);
        const forkRun = s?.runs.find(r => r.parentId);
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
      const cols = [...byRoot.values()]
        .map(group => {
          // 集合内会话线按首 run 时间排序（源对话在上，分支对话在下）
          group.sort((a, b) => (a.runs[0]?.createdAt ?? '').localeCompare(b.runs[0]?.createdAt ?? ''));
          // 集合头主题取最新会话的首 goal（最接近当前话题）
          const latest = group[group.length - 1];
          return { root: group[0].sessionId ?? '(未分组)', sessions: group, topic: latest.runs[0]?.goal ?? '' };
        })
        .sort((a, b) => (b.sessions.at(-1)?.runs.at(-1)?.createdAt ?? '').localeCompare(a.sessions.at(-1)?.runs.at(-1)?.createdAt ?? ''))
        .slice(0, 20);
      setCollections(cols);
      const list = [...bySession.values()];
      setSessions(list);
      return list;
    } catch { return []; }
  }, []);

  const loadWorkspaces = useCallback(async () => {
    try {
      const res = await api.listWorkspaces();
      const items = res.items ?? [];
      setWorkspaces(items);
      // 已存的选中项失效（被删）则清空
      setWorkspaceId(prev => (prev && !items.some((w: any) => w.id === prev) ? '' : prev));
    } catch { /* 静默 */ }
  }, []);

  useEffect(() => {
    if (workspaceId) localStorage.setItem('coral.workspaceId', workspaceId);
    else localStorage.removeItem('coral.workspaceId');
  }, [workspaceId]);

  useEffect(() => {
    // 导航/刷新恢复：自动续接最近会话的逻辑在下方 effect（sessions 变化时）
    loadSessions();
    loadWorkspaces();
  }, [loadSessions, loadWorkspaces]);

  const loadSessionThread = useCallback(async (sid: string | null) => {
    if (!sid) { setSessionRuns([]); return; }
    try {
      const res = await api.listRuns({ sessionId: sid, limit: 100 });
      const items = (res.items ?? []).filter((r: any) => r.mode !== 'graph')
        .map((r: any) => ({ id: r.id, goal: r.goal, final_content: r.final_content, created_at: r.created_at, parent_run_id: r.parent_run_id, fork_from_seq: r.fork_from_seq }))
        .sort((a: any, b: any) => (a.created_at || '').localeCompare(b.created_at || ''));
      // 用户实测语义：分支线要显示"继承的气泡问答"（父 run 被修改那轮之前的完整问答）
      const { api: apiLocal } = await import('../api/client');
      const enriched = await Promise.all(items.map(async (r: any) => {
        if (!r.parent_run_id || !r.fork_from_seq) return r;
        let cp: any = null;
        for (let attempt = 0; attempt < 3 && !cp; attempt++) {
          try { cp = await apiLocal.getRunCheckpoints(r.parent_run_id); }
          catch { await new Promise(res => setTimeout(res, 300 * (attempt + 1))); }
        }
        if (!cp) return r;
        try {
          const target = (cp.items ?? []).find((c: any) => c.seq === r.fork_from_seq) ?? (cp.items ?? [])[0];
          if (!target) return r;
          const bubbles: Array<{ goal: string; answer: string }> = [];
          // 用户语义修正：只显示继承的【提问】气泡（新线的回答就是对这些提问的覆盖，
          // 不再重复显示旧回答）
          for (const m of target.preview ?? []) {
            if (m.role === 'user' && !String(m.contentPreview).startsWith('[system]')) {
              bubbles.push({ goal: String(m.contentPreview), answer: '' });
            }
          }
          return { ...r, inherited: bubbles };
        } catch { return r; }
      }));
      // Fix3：保留已有 inherited（防止 view.runStatus 触发的重载覆盖掉之前加载的继承气泡）
      if (selection.current.sessionId !== sid) return;
      setSessionRuns(prev => enriched.map(item => {
        if (item.inherited?.length) return item;
        const old = prev.find(p => p.id === item.id);
        return old?.inherited?.length ? { ...item, inherited: old.inherited } : item;
      }));

      // 自动订阅正在运行的 run（评测等外部创建的 run 不经 submit 流程，没有 activeRunId——
      // 用户点开会话后应自动看到实时过程，不需要手动刷新）
      const running = (res.items ?? []).find((r: any) => r.status === 'running' || r.status === 'waiting_human');
      if (running && !selection.current.runId) {
        setActiveRunId(running.id);
      }
    } catch { if (selection.current.sessionId === sid) setSessionRuns([]); }
  }, []);

  useEffect(() => { loadSessionThread(currentSessionId); }, [currentSessionId, loadSessionThread]);

  // 产物清单：会话切换/线程刷新（新 run 完成）时拉取
  useEffect(() => {
    if (!currentSessionId) { setArtifactsByRun({}); return; }
    let cancelled = false;
    api.sessionArtifacts(currentSessionId).then(d => {
      if (!cancelled) setArtifactsByRun(d.byRun ?? {});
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
    if (view.runStatus && ['completed', 'failed', 'cancelled'].includes(view.runStatus)) {
      loadSessionThread(currentSessionId);
    }
  }, [view.runStatus, currentSessionId, loadSessionThread]);

  // 会话列表加载后，若无当前会话则选中最近的普通会话（保持续接）。
  // 评测 / 基准这类自动化会话不自动选中：在里面接着提问会把最近一道评测题的完整过程带进新任务；
  // 只有自动化会话时一个都不选，停在"新建任务"
  useEffect(() => {
    if (!currentSessionId && !activeRunId) {
      const pick = pickAutoSession(sessions);
      if (pick?.sessionId) setCurrentSessionId(pick.sessionId);
    }
  }, [sessions, currentSessionId, activeRunId]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [events.length, view.finalContent]);

  // ── 验证判决卡（A2）：从事件流取 run.verified — 级别 + 逐行结果；失败行可人工采纳进 CHECKS.md ──
  const verifyVerdict = useMemo(() => {
    for (let i = events.length - 1; i >= 0; i--) {
      if (events[i].type === 'run.verified') return events[i].payload as any;
    }
    return null;
  }, [events]);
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
  const pendingSend = pending && pending.runId === activeRunId && pending.request.sessionId === currentSessionId ? pending : null;
  const queuedFollowUp = queue.find(m => m.runId === activeRunId);
  const runExecuting = Boolean(activeRunId) && !view.runStatus;

  useEffect(() => {
    if (pendingSend && hasRunEnded(events, pendingSend.runId)) {
      setGoal(pendingSend.text);
      setPending(null);
    }
  }, [events, pendingSend]);

  const prepareMessage = (rawText: string): ChatMessageDraft => {
    const sid = sessionForNewMessage(currentSessionId, sessions, () => `sess_${Date.now().toString(36)}`);
    // 上传上下文注入：明确告诉 agent 用户刚传了哪些文件（消除与磁盘旧文件的歧义）
    const attached = uploadedFiles; // 发送瞬间的快照（await 期间新上传的不属于本条消息）
    const uploadNote = attached.length > 0
      ? `## 用户刚上传的文件（工作区根目录）\n${attached.map(f => `- ${f}`).join('\n')}\n当用户提到"这份文件 / 我上传的文件 / 刚传的文件"时，优先指上述文件（而非工作区里的其他旧文件）。`
      : undefined;
    // @ 引用注入：把消息里的 @文件 解析为工作区路径，指示 agent 开工前先读
    //（若该文件在本会话已分析过，会话上下文已有摘要 — 指令同时覆盖两种情况）
    const rawGoal = rawText.trim();
    const atRefs: string[] = [];
    const goalWithRefs = rawGoal.replace(/@([^\s@，。,]+)/g, (whole, token: string) => {
      const hit = wsFiles.find(f => f.rel === token || f.name === token)
        ?? wsFiles.find(f => f.rel.toLowerCase() === token.toLowerCase() || f.name.toLowerCase() === token.toLowerCase());
      if (!hit) return whole; // 解析不到（可能是邮箱等）— 原样保留
      atRefs.push(hit.rel);
      return `@${hit.rel}`;
    });
    const refNote = atRefs.length > 0
      ? `\n\n## 本消息引用的文件（@ 引用）\n${atRefs.map(r => `- ${r}`).join('\n')}\n开工前先读取上述文件（.docx 用 docx_read，其余用 fs_read）；若其中某些在本会话已分析过且内容未变，可直接利用已有结论不必重读全文。`
      : '';
    return {
      text: rawGoal, runId: activeRunId, attachments: attached, references: atRefs,
      request: {
        goal: atRefs.length > 0 ? goalWithRefs + refNote : rawGoal,
        sessionId: sid, workspaceId: workspaceId || undefined, continueSession: true, extraSystem: uploadNote,
      },
    };
  };

  const sendGoal = async (message: ChatMessageDraft, queued = false) => {
    const { request, attachments, references } = message;
    if (!queued) {
      setSubmitting(true);
      setCurrentSessionId(request.sessionId);
      if (request.sessionId !== currentSessionId) setActiveRunId(null);
    }
    try {
      const res = await api.createRun(request);
      if (attachments.length || references.length) {
        setRunAttachments(prev => ({ ...prev, [res.runId]: [...attachments, ...references] }));
      }
      if (selection.current.sessionId === request.sessionId &&
          (!queued || selection.current.runId === message.runId)) {
        if (!queued) {
          setGoal(prev => prev.trim() === message.text ? '' : prev);
          setUploadedFiles(prev => prev.filter(f => !attachments.includes(f)));
        }
        setActiveRunId(res.runId);
      }
      loadSessions();
    } catch (err: any) {
      alert(t('chat.createRunFailed', { message: err.message }));
      if (queued) setPending(message);
    } finally {
      if (!queued) setSubmitting(false);
    }
  };

  const submit = () => {
    if (!goal.trim() || submitting) return;
    const message = prepareMessage(goal);
    if (runExecuting && message.request.sessionId === currentSessionId) {
      setPending(message);
      setGoal('');
      return;
    }
    void sendGoal(message);
  };

  const chooseInject = async () => {
    if (!pendingSend || !pendingSend.runId) return;
    setPending(null);
    try {
      const r = await api.injectRunInput(pendingSend.runId, pendingSend.text);
      setInjectNote(t('chat.injectDone', { n: r.queued }));
    } catch {
      setInjectNote(t('chat.injectFallback'));
      void sendGoal(pendingSend, true);
    }
    setTimeout(() => setInjectNote(null), 6000);
  };

  const chooseQueue = () => {
    if (!pendingSend || queuedFollowUp) return;
    setQueue(prev => [...prev, pendingSend]);
    setUploadedFiles(prev => prev.filter(f => !pendingSend.attachments.includes(f)));
    setPending(null);
    setInjectNote(t('chat.queuedDone'));
    setTimeout(() => setInjectNote(null), 6000);
  };

  const cancelPendingSend = () => {
    if (!pendingSend) return;
    setGoal(pendingSend.text);
    setPending(null);
  };

  // 拒绝时可以留一句说明：模型据此改做法，而不是硬失败或放弃
  const decide = async (approvalId: string, approved: boolean, reason?: string) => {
    if (!activeRunId) return;
    try {
      await api.resolveApproval(activeRunId, approvalId, approved, undefined, reason);
    } catch (err: any) {
      alert(t('chat.approvalFailed', { message: err.message }));
    }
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

  // 预算超限后续接：同会话新 run，checkpoint 续接上一轮进度，预算按 run 重置。
  // 不注入 uploadNote — 续接围绕上一轮任务，附件若需要会由用户随下一条消息再发。
  const continueRun = async () => {
    if (!currentSessionId || submitting) return;
    setSubmitting(true);
    try {
      const res = await api.createRun({
        // 终审 P2：续接 goal 聚焦"完成剩余项"（配合 checkpoint 续接，模型直接从断点继续）。
        // 不写中断原因：预算耗尽 / 原地打转被终止 / 网络不可用都会走到这里
        goal: '继续：上一轮中途中断了，请直接从上次进度继续（已完成的部分不要重做），完成剩余步骤并产出最终成果。若中途需要长篇输出，请分步写盘再合并，避免单次超长。',
        sessionId: currentSessionId,
        workspaceId: workspaceId || undefined,
        continueSession: true,
      });
      setActiveRunId(res.runId);
      loadSessions();
    } catch (err: any) {
      alert(t('chat.continueFailed', { message: err.message }));
    } finally {
      setSubmitting(false);
    }
  };

  // 先汇报：长任务跑到一半，用户想立刻看到目前的结论 — 走"运行中补充"的同一条通道，
  // 在下一个步边界送达模型（不是打断：正在执行的工具照常跑完）。8 秒内只发一次，防连点刷屏
  const reportSentAt = useRef(0);
  const reportNow = async () => {
    if (!activeRunId || Date.now() - reportSentAt.current < 8000) return;
    reportSentAt.current = Date.now();
    try {
      await api.injectRunInput(activeRunId, t('chat.reportNowMessage'));
      setInjectNote(t('chat.reportNowSent'));
      setTimeout(() => setInjectNote(null), 4000);
    } catch { /* 点下去的瞬间任务刚好结束：什么都不用做 */ }
  };

  const cancel = async () => {
    if (!activeRunId) return;
    try {
      await api.cancelRun(activeRunId);
    } catch { /* ignore */ }
  };

  /** 侧栏单条会话条目（集合内嵌入时缩进） */
  const renderSessionItem = (s: SessionItem, nested = false) => {
    const isSession = Boolean(s.sessionId);
    const active = isSession ? currentSessionId === s.sessionId : activeRunId === s.runs[0]?.id;
    const title = s.runs[0]?.goal?.slice(0, 24) || t('chat.conversation');
    return (
      <div
        key={s.sessionId ?? `ungrouped-${s.runs[0]?.id}`}
        className={`group flex items-center gap-2 w-full text-left p-2.5 text-xs transition-colors cursor-pointer ${nested ? 'pl-4' : ''} ${
          active ? 'bg-brand-soft text-brand border border-brand/20' : 'text-fg-secondary hover:bg-bg-elev/40 border border-transparent'
        }`}
        onClick={() => {
          if (isSession) {
            setCurrentSessionId(s.sessionId);
            setActiveRunId(s.runs[0]?.id ?? null);
          } else {
            setActiveRunId(s.runs[0]?.id ?? null);
            setCurrentSessionId(null);
          }
        }}
      >
        <MessageSquare className="w-3.5 h-3.5 shrink-0" />
        <div className="flex-1 min-w-0">
          <p className="truncate">{title}</p>
          <p className="text-[10px] text-fg-muted mt-0.5">
            {s.runs.length > 1 ? `${t('chat.turns', { count: s.runs.length })} · ` : ''}{t(statusLabel(s.runs[0]?.status ?? ''))} · {new Date(s.runs[0]?.createdAt ?? 0).toLocaleDateString('zh-CN')}
          </p>
        </div>
        <button
          onClick={e => {
            e.stopPropagation();
            if (isSession) handleDeleteSession(s.sessionId);
            else handleDeleteRun(s.runs[0]?.id ?? '');
          }}
          title={isSession ? t('chat.deleteThread') : t('chat.deleteConversation')}
          className="opacity-0 group-hover:opacity-100 text-fg-disabled hover:text-status-danger cursor-pointer shrink-0 transition-opacity"
        >
          <Trash2 className="w-3.5 h-3.5" />
        </button>
      </div>
    );
  };

  return (
    <div className="flex h-screen">
      {queue.map(message => (
        <WaitForRun key={message.runId} runId={message.runId!} visibleEvents={message.runId === activeRunId ? events : undefined} onFinish={() => {
          setQueue(prev => prev.filter(item => item !== message));
          void sendGoal(message, true);
        }} />
      ))}
      {/* 左侧：历史会话 */}
      <aside className="w-64 shrink-0 border-r border-glass-border glass rounded-none flex flex-col">
        <div className="p-3 border-b border-glass-border flex items-center justify-between">
          <span className="text-xs text-fg-muted flex items-center gap-1"><History className="w-3.5 h-3.5" /> {t('chat.history')}</span>
          <button
            onClick={() => { setActiveRunId(null); setCurrentSessionId(`sess_${Date.now().toString(36)}`); setUploadedFiles([]); }}
            className="text-xs text-brand hover:text-brand-hover flex items-center gap-1 cursor-pointer"
            title={t('chat.startNewSession')}
          >
            <Plus className="w-3.5 h-3.5" /> {t('chat.new')}
          </button>
        </div>
        <div className="flex-1 overflow-y-auto p-2 space-y-1">
          {sessions.length === 0 && <p className="text-xs text-fg-muted p-2">{t('chat.noHistory')}</p>}
          {collections.map(col => {
            // 单会话 = 单条目；多会话 = 可折叠对话集（点开看全部对话线：原对话 + 分支）
            if (col.sessions.length <= 1) {
              const s = col.sessions[0];
              return renderSessionItem(s);
            }
            const expanded = expandedSets.has(col.root);
            const totalRuns = col.sessions.reduce((n, s) => n + s.runs.length, 0);
            return (
              <div key={col.root} className="rounded-lg border border-glass-border/60 overflow-hidden">
                <button
                  onClick={() => setExpandedSets(prev => {
                    const next = new Set(prev);
                    next.has(col.root) ? next.delete(col.root) : next.add(col.root);
                    return next;
                  })}
                  className="w-full px-2.5 py-1.5 bg-bg-elev/40 text-[11px] text-fg-secondary flex items-center gap-1.5 cursor-pointer hover:bg-bg-elev/60 text-left">
                  {expanded ? <ChevronDown className="w-3 h-3 shrink-0" /> : <ChevronRight className="w-3 h-3 shrink-0" />}
                  <GitBranch className="w-3 h-3 text-brand shrink-0" />
                  <span className="truncate flex-1 font-medium">{col.topic.slice(0, 22)}…</span>
                  <span className="text-fg-muted shrink-0">{t('chat.threadsRuns', { threads: col.sessions.length, runs: totalRuns })}</span>
                </button>
                {expanded && (
                  <div className="pb-1">
                    <p className="px-3 pt-1 text-[10px] text-fg-muted">{t('chat.threadListHint')}</p>
                    {col.sessions.map(s => renderSessionItem(s, true))}
                  </div>
                )}
              </div>
            );
          })}
          {/* 旧渲染已由 collections 取代 */}
        </div>
      </aside>

      {/* 主区 */}
      <div className="flex-1 flex flex-col min-w-0">
        <div className="p-5 border-b border-glass-border glass rounded-none flex items-center gap-3">
          <Bot className="w-6 h-6 text-brand" />
          <div className="flex-1">
            <h1 className="text-lg font-heading font-bold text-fg-primary">{t('chat.title')}</h1>
            <p className="text-xs text-fg-muted">
              {t('chat.subtitle')} {connected ? t('chat.liveConnected') : ''}
              {ctxUsage && ctxUsage.contextMax > 0 && (() => {
                const pct = Math.min(100, Math.round((ctxUsage.contextChars / ctxUsage.contextMax) * 100));
                const kb = Math.round(ctxUsage.contextChars / 1024);
                const maxKb = Math.round(ctxUsage.contextMax / 1024);
                const color = pct > 85 ? 'text-status-danger' : pct > 60 ? 'text-status-warning' : 'text-fg-muted';
                return (
                  <span className={`ml-2 inline-flex items-center gap-1 ${color}`} title={t('chat.contextUsageTooltip', { messages: ctxUsage.messageCount, files: ctxUsage.sessionContext?.fileCount ?? 0 })}>
                    <Database className="w-3 h-3" />
                    {kb}/{maxKb}KB ({pct}%)
                  </span>
                );
              })()}
              {tokenUsage && (() => {
                const pct = Math.min(100, Math.round((tokenUsage.used / tokenUsage.budget) * 100));
                const wan = (n: number) => (n >= 10000 ? `${(n / 10000).toFixed(1)}${t('chat.wanUnit')}` : String(n));
                const color = pct > 85 ? 'text-status-danger' : pct > 60 ? 'text-status-warning' : 'text-fg-muted';
                return (
                  <span className={`ml-2 inline-flex items-center gap-1 ${color}`} title={t('chat.tokenUsageTooltip')}>
                    <Coins className="w-3 h-3" />
                    {wan(tokenUsage.used)}/{wan(tokenUsage.budget)} ({pct}%)
                  </span>
                );
              })()}
            </p>
          </div>
          {/* 工作区选择器 + 快捷新建 + 权限快改 */}
          <div className="flex items-center gap-2 text-xs">
            <FolderOpen className="w-4 h-4 text-fg-muted" />
            <Select
              value={workspaceId}
              onChange={e => {
                if (e.target.value === '__new__') { setWsModal({ open: true, name: '', dir: '', permission: 'ask', error: '' }); return; }
                setWorkspaceId(e.target.value);
              }}
              className="!w-52 text-xs"
            >
              <option value="">{workspaces.length === 0 ? t('chat.workspaceUnbound') : t('chat.workspaceDontBind')}</option>
              {workspaces.map(w => (
                <option key={w.id} value={w.id}>{w.name}</option>
              ))}
              <option value="__new__">{t('chat.newWorkspaceOption')}</option>
            </Select>
            {workspaceId && (
              <Select
                value={workspaces.find(w => w.id === workspaceId)?.permission ?? 'ask'}
                onChange={e => changePermission(e.target.value)}
                className="!w-24 text-xs"
              title={t('chat.permissionTitle')}
            >
              <option value="readonly">{t('chat.permReadonly')}</option>
              <option value="ask">{t('chat.permAsk')}</option>
              <option value="auto">{t('chat.permAuto')}</option>
              </Select>
            )}
            <button
              onClick={() => setWsModal({ open: true, name: '', dir: '', permission: 'ask', error: '' })}
              className="p-1 rounded-md text-fg-muted hover:text-brand hover:bg-bg-elev/40 cursor-pointer"
              title={t('chat.newWorkspaceTitle')}
            >
              <FolderPlus className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* 运行视图 */}
        <div className="flex-1 overflow-y-auto px-4 md:px-12 py-6 space-y-4 w-full">
          {!activeRunId && (
            <div className="text-center py-16">
              <div className="w-14 h-14 bg-brand-soft rounded-2xl flex items-center justify-center mx-auto mb-3 border border-brand/30">
                <Bot className="w-7 h-7 text-brand" />
              </div>
              <h2 className="text-base font-heading font-medium text-fg-primary mb-1">{t('chat.emptyGoalTitle')}</h2>
              <p className="text-fg-muted text-sm mb-5">{t('chat.emptyGoalDesc')}</p>
              <div className="flex flex-wrap justify-center gap-2 max-w-xl mx-auto">
                {[t('chat.exampleSummarize'), t('chat.exampleWorkspaceFiles'), t('chat.exampleNotesToTable')].map(ex => (
                  <button key={ex} onClick={() => setGoal(ex)}
                    className="px-3 py-1.5 glass border border-glass-border rounded-full text-xs text-fg-secondary hover:border-brand/40 hover:text-brand cursor-pointer">
                    {ex}
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* 会话线程：此前的轮次（静态问答气泡）— 多轮对话连续视图 */}
          {sessionRuns
            .filter(r => r.id !== activeRunId)
            .map(r => (
              <div key={r.id} className={`space-y-3 msg-enter ${r.parent_run_id ? 'ml-8 border-l-2 border-brand/30 pl-3' : ''}`}>
                {r.parent_run_id && (
                  <div className="text-[11px] text-brand/80 flex items-center gap-1">
                    <GitBranch className="w-3 h-3" /> {t('chat.branchLine', { seq: r.fork_from_seq ?? '?' })}
                    {r.inherited && r.inherited.length > 0 && <span className="text-fg-muted">{t('chat.inheritedReadonly')}</span>}
                  </div>
                )}
                {r.inherited?.map((b, i) => (
                  <div key={`inh-${i}`} className="opacity-60 flex justify-end">
                    <div className="max-w-[80%] bg-bg-raise text-fg-secondary rounded-3xl px-4 py-2 text-xs whitespace-pre-wrap break-words border border-glass-border/40 opacity-70">{b.goal}</div>
                  </div>
                ))}
                <div className="flex justify-end">
                  <div className="max-w-[80%] bg-bg-raise text-fg-primary rounded-3xl px-5 py-3 text-sm whitespace-pre-wrap break-words border border-glass-border/50">{(() => { const g = String(r.goal); const cut = g.indexOf('\n\n（本对话继承自'); return cut >= 0 ? g.slice(0, cut) : g; })()}</div>
                </div>
                <SentAttachments names={runAttachments[r.id]} />
                <ProcessSection runId={r.id} defaultOpen={false} />
                {(r.final_content || '').trim() && (
                  <div className="flex justify-start">
                    <div className="max-w-[85%] chat-bubble-ai text-sm leading-relaxed">
                      <p className="text-sm text-fg-primary whitespace-pre-wrap break-words">{r.final_content}</p>
                    </div>
                  </div>
                )}
                {(() => {
                  const arts = allArtifacts[r.id];
                  if (!arts?.length) return null;
                  return (
                    <div className="flex justify-start">
                      <div className="flex flex-wrap gap-1.5 max-w-[85%] items-center">
                        <span className="text-[10px] text-fg-muted">{t('chat.artifactsProduced')}</span>
                        {arts.map(a => (
                          <button
                            key={a.rel}
                            onClick={() => openPreview(a.rel)}
                            title={t('chat.clickToPreview', { file: a.rel })}
                            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs bg-brand-soft/50 text-brand border border-brand/25 hover:bg-brand-soft cursor-pointer"
                          >
                            <FileText className="w-3 h-3 shrink-0" />
                            <span className="truncate max-w-40">{a.name}</span>
                            {a.action === 'modify' && <span className="text-[9px] opacity-70">{t('chat.actionModify')}</span>}
                          </button>
                        ))}
                      </div>
                    </div>
                  );
                })()}
              </div>
            ))}
          {activeRunId && <RunLiveView goal={(() => { const g = sessions.flatMap(s => s.runs).find(r => r.id === activeRunId)?.goal ?? sessionRuns.find(r => r.id === activeRunId)?.goal ?? ''; const cut = g.indexOf('\n\n（本对话继承从'); return cut >= 0 ? g.slice(0, cut) : g; })()} attachments={runAttachments[activeRunId]} inherited={sessionRuns.find(r => r.id === activeRunId)?.inherited} view={view} events={events} streamingText={streamingText} fullFinal={fullFinal} thinking={thinking} reasoning={thinking && reasoning && reasoning.step === thinking.step ? reasoning : null} onReportNow={runExecuting ? reportNow : undefined} onDecide={decide} onContinue={continueRun} />}
          {/* 活跃 run 的产物 chips（实时 — 事件流派生，不等终态刷新） */}
          {(() => {
            const arts = activeRunId ? allArtifacts[activeRunId] : null;
            if (!arts?.length) return null;
            return (
              <div className="flex justify-start">
                <div className="flex flex-wrap gap-1.5 items-center">
                  <span className="text-[10px] text-fg-muted">{t('chat.artifactsInProgress')}</span>
                  {arts.map(a => (
                    <button key={a.rel} onClick={() => openPreview(a.rel)} title={t('chat.clickToPreview', { file: a.rel })} className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs bg-brand-soft/50 text-brand border border-brand/25 hover:bg-brand-soft cursor-pointer">
                      <FileText className="w-3 h-3 shrink-0" /><span className="truncate max-w-40">{a.name}</span>
                    </button>
                  ))}
                </div>
              </div>
            );
          })()}
          <div ref={bottomRef} />
        </div>

        {/* 右侧产物预览抽屉（md/txt/json/csv 直读；docx 提取全文；pdf/图片浏览器原生渲染） */}
        {preview?.open && (
          <div className="fixed inset-y-0 right-0 w-[460px] max-w-[94vw] bg-bg-panel border-l border-glass-border shadow-2xl z-40 flex flex-col">
            <div className="flex items-center gap-2 px-4 py-3 border-b border-glass-border shrink-0">
              <FileText className="w-4 h-4 text-brand shrink-0" />
              <span className="text-sm font-medium text-fg-primary truncate flex-1" title={preview.name}>{preview.name}</span>
              {preview.rawUrl && (
                <a href={`${preview.rawUrl}${preview.rawUrl.includes('?') ? '&' : '?'}download=1`} download className="text-xs text-fg-muted hover:text-brand flex items-center gap-1 shrink-0">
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
              {!preview.loading && !preview.error && preview.kind === 'text' && (
                <pre className="p-4 text-xs font-mono text-fg-secondary whitespace-pre-wrap break-words leading-5">{preview.content}</pre>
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
                  {preview.rawUrl && <a href={`${preview.rawUrl}&download=1`} download className="inline-flex items-center gap-1 text-brand hover:underline"><Download className="w-3 h-3" /> {t('chat.downloadToView')}</a>}
                </div>
              )}
            </div>
          </div>
        )}

        {/* 输入区 */}
        <div className="p-4 bg-bg-panel border-t border-glass-border input-glow">
          {uploadedFiles.length > 0 && (
            <div className="max-w-4xl mx-auto mb-2 flex flex-wrap gap-1.5 items-center">
              {uploadedFiles.map(name => (
                <span key={name} className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs bg-status-success/10 text-status-success border border-status-success/30">
                  <Type className="w-3 h-3" /> {name}
                  <button className="text-status-success/60 hover:text-status-danger cursor-pointer" title={t('chat.removeFromList')} onClick={() => setUploadedFiles(prev => prev.filter(f => f !== name))}>×</button>
                </span>
              ))}
              <span className="text-[11px] text-fg-muted ml-1">{t('chat.attachmentStagingHint')}</span>
            </div>
          )}
          <div className="max-w-4xl mx-auto flex gap-3 items-end relative">
            {/* 斜杠命令弹窗（输入 "/" 触发；实时过滤 + 键盘选择） */}
            {slashOpen && (
              <div className="absolute bottom-full left-0 right-24 mb-2 bg-bg-panel border border-glass-border rounded-xl shadow-xl overflow-hidden z-20 expand-anim">
                <div className="px-3 py-1.5 text-[10px] text-fg-muted border-b border-glass-border/60 bg-bg-elev/40">
                  {t('chat.slashHint')}
                </div>
                {slashMatches.map((c, i) => (
                  <button
                    key={c.name}
                    className={`w-full text-left px-3 py-2 flex items-start gap-2 cursor-pointer transition-colors ${i === slashIndex ? 'bg-brand-soft/60' : 'hover:bg-bg-elev/40'}`}
                    onMouseEnter={() => setSlashIndex(i)}
                    onClick={() => pickSlash(c.name)}
                  >
                    <span className={`font-mono text-xs mt-0.5 ${i === slashIndex ? 'text-brand' : 'text-fg-primary'}`}>/{c.name}</span>
                    <span className="min-w-0">
                      <span className="block text-xs text-fg-secondary truncate">{c.description}</span>
                      {c.argumentHint && <span className="block text-[10px] text-fg-muted font-mono truncate">{c.argumentHint}</span>}
                    </span>
                  </button>
                ))}
              </div>
            )}
            {/* @ 文件引用弹窗（引用工作区文件作为上下文） */}
            {atOpen && (
              <div className="absolute bottom-full left-0 right-24 mb-2 bg-bg-panel border border-glass-border rounded-xl shadow-xl overflow-hidden z-20 expand-anim">
                <div className="px-3 py-1.5 text-[10px] text-fg-muted border-b border-glass-border/60 bg-bg-elev/40">
                  {t('chat.atFileHint')}
                </div>
                {atMatches.map((f, i) => (
                  <button
                    key={f.rel}
                    className={`w-full text-left px-3 py-2 flex items-center gap-2 cursor-pointer transition-colors ${i === atIndex ? 'bg-brand-soft/60' : 'hover:bg-bg-elev/40'}`}
                    onMouseEnter={() => setAtIndex(i)}
                    onClick={() => pickAt(f.rel)}
                  >
                    <FileText className={`w-3.5 h-3.5 shrink-0 ${i === atIndex ? 'text-brand' : 'text-fg-muted'}`} />
                    <span className="font-mono text-xs text-fg-primary truncate">{f.rel}</span>
                    <span className="ml-auto text-[10px] text-fg-disabled shrink-0">{(f.size / 1024).toFixed(1)}KB</span>
                  </button>
                ))}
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
                        <Button onClick={() => { setGoal(optimizer.optimized ?? ''); setOptimizer(null); requestAnimationFrame(() => { const el = document.querySelector('textarea') as HTMLTextAreaElement | null; el?.focus(); }); }}>
                          {t('chat.applyOptimized')}
                        </Button>
                      </div>
                    </>
                  )}
                </div>
              </div>
            )}
            {/* 验证判决卡：级别徽章 + 逐行结果；失败行一键采纳为永久检查（一错一规） */}
            {verifyVerdict && verifyVerdict.totalCount > 0 && (
              <div className={`mb-2 p-3 rounded-lg border ${verifyVerdict.passed ? 'border-emerald-400/40 bg-emerald-400/5' : 'border-orange-400/40 bg-orange-400/5'}`}>
                <div className="flex items-center gap-2 mb-1.5">
                  {verifyVerdict.passed
                    ? <ShieldCheck className="w-4 h-4 text-emerald-400 shrink-0" />
                    : <ShieldAlert className="w-4 h-4 text-orange-400 shrink-0" />}
                  <span className="text-xs font-medium text-fg-primary">
                    {t('chat.verifyTitle', { p: verifyVerdict.passedCount, n: verifyVerdict.totalCount })}
                  </span>
                  <span className={`text-[10px] px-1.5 py-px rounded ${verifyVerdict.level >= 4 ? 'bg-emerald-400/15 text-emerald-400' : 'bg-orange-400/15 text-orange-400'}`}>
                    {t('chat.verifyLevel', { l: verifyVerdict.level })}
                  </span>
                  {verifyVerdict.rounds > 1 && <span className="text-[10px] text-fg-muted">{t('chat.verifyRounds', { r: verifyVerdict.rounds })}</span>}
                </div>
                <div className="space-y-1">
                  {(verifyVerdict.results ?? []).map((r: any, i: number) => (
                    <div key={i} className={`flex items-start gap-1.5 text-[11px] ${r.pass ? 'text-fg-muted' : 'text-fg-secondary'}`}>
                      <span className="shrink-0">{r.pass ? '✓' : r.unverifiable ? '？' : '✗'}</span>
                      <span className="flex-1">{r.line}{!r.pass && r.evidence ? <span className="text-fg-disabled"> — {r.evidence}</span> : null}</span>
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
                </div>
              </div>
            )}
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
            {/* 运行中输入选择条：run 执行中发送 → 立即补充（注入当前任务）/ 排队（终态后自动发送） */}
            {pendingSend && (
              <div className="mb-2 p-2.5 rounded-lg border border-brand/40 bg-brand-soft/30">
                <p className="text-xs text-fg-secondary mb-2 truncate" title={pendingSend.text}>
                  “{pendingSend.text.length > 80 ? pendingSend.text.slice(0, 80) + '…' : pendingSend.text}”
                </p>
                <div className="flex items-center gap-2 flex-wrap">
                  <Button size="sm" onClick={chooseInject} icon={<Zap className="w-3.5 h-3.5" />}>{t('chat.injectNow')}</Button>
                  <Button size="sm" variant="ghost" disabled={Boolean(queuedFollowUp)} onClick={chooseQueue} icon={<Inbox className="w-3.5 h-3.5" />}>{t('chat.injectQueue')}</Button>
                  <Button size="sm" variant="ghost" onClick={cancelPendingSend}>{t('chat.injectCancel')}</Button>
                  <span className="ml-auto text-[11px] text-fg-muted">{t('chat.injectHint')}</span>
                </div>
              </div>
            )}
            {queuedFollowUp && (
              <p className="mb-1.5 text-[11px] text-fg-muted flex items-center gap-1">
                <Inbox className="w-3 h-3" /> {t('chat.queuedWaiting')}：“{queuedFollowUp.text.length > 40 ? queuedFollowUp.text.slice(0, 40) + '…' : queuedFollowUp.text}”
              </p>
            )}
            {injectNote && <p className="mb-1.5 text-[11px] text-status-success">{injectNote}</p>}
            <Textarea
              value={goal}
              onChange={e => {
                setGoal(e.target.value);
                setSlashDismissed(false);
                setAtDismissed(false);
                // 输入框自适应高度（2~12 行）
                const el = e.target as HTMLTextAreaElement;
                el.style.height = 'auto';
                el.style.height = Math.min(el.scrollHeight, 288) + 'px';
              }}
              onKeyDown={e => {
                // @ 文件引用弹窗（与斜杠弹窗互斥 — 触发条件不同天然互斥）
                if (atOpen && !e.nativeEvent.isComposing) {
                  if (e.key === 'ArrowDown') { e.preventDefault(); setAtIndex(i => (i + 1) % atMatches.length); return; }
                  if (e.key === 'ArrowUp') { e.preventDefault(); setAtIndex(i => (i - 1 + atMatches.length) % atMatches.length); return; }
                  if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) { e.preventDefault(); pickAt(atMatches[atIndex].rel); return; }
                  if (e.key === 'Escape') { e.preventDefault(); setAtDismissed(true); return; }
                }
                // 斜杠弹窗激活时的键盘交互（IME 组合态不拦截）
                if (slashOpen && !e.nativeEvent.isComposing) {
                  if (e.key === 'ArrowDown') { e.preventDefault(); setSlashIndex(i => (i + 1) % slashMatches.length); return; }
                  if (e.key === 'ArrowUp') { e.preventDefault(); setSlashIndex(i => (i - 1 + slashMatches.length) % slashMatches.length); return; }
                  if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) { e.preventDefault(); pickSlash(slashMatches[slashIndex].name); return; }
                  if (e.key === 'Escape') { e.preventDefault(); setSlashDismissed(true); return; }
                }
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); submit(); }
              }}
              placeholder={t(isAutomationSession(currentSessionId, sessions) ? 'chat.goalPlaceholderAutomation' : 'chat.goalPlaceholder')}
              rows={2}
              className="flex-1 resize-none"
            />
            <label
              className="cursor-pointer p-2 rounded-lg hover:bg-bg-elev/40 text-fg-muted hover:text-brand"
              title={workspaceId ? t('chat.uploadToWorkspace') : t('chat.uploadNeedWorkspaceFirst')}
              onClick={e => { if (!workspaceId) { e.preventDefault(); alert(t('chat.uploadNeedWorkspaceAlert')); } }}
            >
              <Upload className="w-4 h-4" />
              <input type="file" className="hidden" onChange={e => { const f = e.target.files?.[0]; if (f) handleUpload(f); e.target.value = ''; }} />
            </label>
            <button
              onClick={runOptimize}
              disabled={submitting}
              className="p-2 rounded-lg hover:bg-bg-elev/40 text-fg-muted hover:text-brand cursor-pointer disabled:opacity-50"
              title={t('chat.optimizeButtonTitle')}
            >
              {optimizer?.loading ? <Loader2 className="w-4 h-4 animate-spin text-brand" /> : <Wand2 className="w-4 h-4" />}
            </button>
            {activeRunId && !view.runStatus ? (
              <button onClick={cancel} className="w-9 h-9 rounded-full bg-status-danger text-white flex items-center justify-center cursor-pointer hover:opacity-80 btn-press shrink-0"><Square className="w-3.5 h-3.5" /></button>
            ) : (
              <button onClick={submit} disabled={submitting} className="w-9 h-9 rounded-full bg-brand text-white flex items-center justify-center cursor-pointer hover:bg-brand-hover disabled:opacity-50 btn-press shrink-0"><Send className="w-4 h-4" /></button>
            )}
          </div>
        </div>

        {/* 新建工作区弹窗 */}
        <Modal
          open={wsModal.open}
          onClose={() => setWsModal(m => ({ ...m, open: false }))}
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
              <Input value={wsModal.dir} onChange={e => setWsModal(m => ({ ...m, dir: e.target.value }))} placeholder="D:\\projects\\my-notes" />
              <p className="text-[10px] text-fg-muted mt-1">{t('chat.workspaceDirHint')}</p>
            </div>
            <div>
              <label className="block text-xs text-fg-muted mb-1">{t('chat.permissionLabel')}</label>
              <Select value={wsModal.permission} onChange={e => setWsModal(m => ({ ...m, permission: e.target.value }))}>
                <option value="ask">{t('chat.permAskFull')}</option>
                <option value="readonly">{t('chat.permReadonly')}</option>
                <option value="auto">{t('chat.permAutoFull')}</option>
              </Select>
            </div>
            {wsModal.error && <p className="text-xs text-status-danger">{wsModal.error}</p>}
          </div>
        </Modal>
      </div>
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
  defaultOpen = false,
  onReportNow,
}: {
  runId?: string;
  liveView?: ReturnType<typeof deriveRunView>;
  defaultOpen?: boolean;
  /** 运行中可用：让模型先给出目前的结论（长任务不用干等到结束） */
  onReportNow?: () => void;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const [loaded, setLoaded] = useState<ReturnType<typeof deriveRunView> | null>(null);
  const { t } = useI18n();

  useEffect(() => {
    if (!open || liveView || loaded || !runId) return;
    let cancelled = false;
    api.getRun(runId).then((d: any) => {
      if (!cancelled) setLoaded(deriveRunView(d.events ?? []));
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [open, runId, liveView, loaded]);

  const isTerminal = Boolean(liveView?.runStatus && ['completed', 'failed', 'cancelled'].includes(liveView.runStatus));
  const prevTerminal = useRef(false);
  useEffect(() => {
    if (isTerminal && !prevTerminal.current) setOpen(false);
    prevTerminal.current = isTerminal;
  }, [isTerminal]);

  const v = liveView ?? loaded;
  const toolCount = v?.toolCards.length ?? 0;
  const running = Boolean(liveView) && !liveView!.runStatus;

  return (
    <div className="glass rounded-xl border border-glass-border overflow-hidden">
      <div className="flex items-center">
      <button
        className="flex-1 min-w-0 flex items-center gap-2 px-3 py-2 text-xs cursor-pointer text-left hover:bg-bg-elev/30"
        onClick={() => setOpen(o => !o)}
      >
        {running
          ? <Loader2 className="w-3.5 h-3.5 text-status-info animate-spin shrink-0" />
          : <Activity className="w-3.5 h-3.5 text-fg-muted shrink-0" />}
        <span className="text-fg-secondary font-medium">{running ? t('chat.executing') : t('chat.executionProcess')}</span>
        {v && (
          <span className="text-fg-muted">
            {t('chat.toolCallsCount', { count: toolCount })}{v.todos.length > 0 ? ' · ' + t('chat.todosProgress', { done: v.todos.filter(td => td.status === 'completed').length, total: v.todos.length }) : ''}
          </span>
        )}
        <span className="flex-1" />
        {open ? <ChevronDownIcon className="w-3.5 h-3.5 text-fg-muted" /> : <ChevronRight className="w-3.5 h-3.5 text-fg-muted" />}
      </button>
      {running && onReportNow && (
        <button
          className="shrink-0 mr-2 px-2 py-1 rounded-md text-[11px] text-fg-secondary hover:text-fg-primary hover:bg-bg-elev/40 border border-glass-border cursor-pointer"
          onClick={onReportNow}
        >
          {t('chat.reportNow')}
        </button>
      )}
      </div>
      {open && (
        <div className="px-3 pb-3 space-y-2 max-h-[480px] overflow-y-auto">
          {!v && <p className="text-xs text-fg-muted py-2">{t('chat.loadingEvents')}</p>}
          {v && <ExecutionLogView todos={v.todos} toolCards={v.toolCards} running={running} />}
        </div>
      )}
    </div>
  );
}

/**
 * 等待可见（2026-11-24 性能体检落地）：推理模型先思考后下笔——实测从发出任务到看见第一个字
 * 中位 14.8 秒、p90 49 秒，此前这段时间界面上只有一个转圈。现在显示"思考中 · N 秒"，
 * 模型输出思考过程时把它直播出来（默认只露最后一截，可展开）。
 */
function ThinkingIndicator({ since, reasoning }: { since: number; reasoning: ReasoningLive | null }) {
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
  return (
    <div className="flex justify-start">
      <div className="max-w-[85%] chat-bubble-ai text-xs leading-relaxed text-fg-secondary">
        <p className="flex items-center gap-2 flex-wrap">
          <span className="animate-pulse text-status-info" aria-hidden>●</span>
          <span data-testid="thinking-timer">{t('chat.thinkingTimer', { sec: seconds })}</span>
          {text && (
            <button
              className="underline decoration-dotted cursor-pointer text-fg-muted hover:text-fg-primary"
              onClick={() => setExpanded(v => !v)}
            >
              {t(expanded ? 'chat.reasoningHide' : 'chat.reasoningShow')}
            </button>
          )}
        </p>
        {text && !expanded && (
          <p className="mt-1 text-fg-muted whitespace-pre-wrap break-words line-clamp-2">{text.slice(-160)}</p>
        )}
        {text && expanded && (
          <div className="mt-2">
            <pre className="max-h-48 overflow-y-auto whitespace-pre-wrap break-words text-[11px] font-mono text-fg-secondary bg-bg-panel/60 rounded-lg p-3 border border-glass-border">{text}</pre>
            <p className="mt-1 text-[11px] text-fg-muted">{t('chat.reasoningHint')}</p>
          </div>
        )}
      </div>
    </div>
  );
}

/** 已发送消息的附件标记（只读、弱化样式 — 告诉用户文件跟着哪条消息走了） */
function SentAttachments({ names }: { names?: string[] }) {
  if (!names || names.length === 0) return null;
  return (
    <div className="flex justify-end">
      <div className="flex flex-wrap gap-1.5 justify-end">
        {names.map(name => (
          <span key={name} className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] text-fg-muted bg-bg-elev/40 border border-glass-border">
            <Upload className="w-3 h-3" /> {name}
          </span>
        ))}
      </div>
    </div>
  );
}


function statusLabel(s: string): string {
  return ({ created: 'chat.statusCreated', running: 'chat.statusRunning', waiting_human: 'chat.statusWaitingApproval', completed: 'chat.statusCompleted', failed: 'chat.statusFailed', cancelled: 'chat.statusCancelled' } as Record<string, string>)[s] ?? s;
}

/** 单个 run 的直播视图（goal + todo + 工具卡 + 审批 + 最终回答） */
/** 待审批卡片：拒绝时可以留一句说明——模型据此改做法，而不是硬失败或放弃（"拒绝并说明"） */
function PendingApprovalCard({ a, onDecide }: {
  a: { approvalId: string; tool: string; input: unknown; diff?: string | null; alwaysConfirm?: boolean };
  onDecide: (approvalId: string, approved: boolean, reason?: string) => void;
}) {
  const { t } = useI18n();
  const [reason, setReason] = useState('');
  return (
    <Card className="!p-4 border-status-warn/40">
      <h3 className="text-sm font-semibold text-status-warn mb-2 flex items-center gap-1.5">
        <ShieldAlert className="w-4 h-4" /> {t('chat.approvalNeeded', { tool: a.tool })}
      </h3>
      {/* 必须人工确认的审批（如把记忆标成"你已确认"）：写明它每次都要本人批准，不会自动放行 */}
      {a.alwaysConfirm && <p className="text-[11px] text-fg-muted mb-2">{t('chat.approvalHumanOnly')}</p>}
      {a.diff ? (
        <pre className="bg-bg-panel/60 rounded-lg p-3 text-[11px] font-mono overflow-auto max-h-64 whitespace-pre-wrap break-all border border-glass-border">
          {a.diff.split('\n').map((line, i) => (
            <div key={i} className={
              line.startsWith('+') ? 'text-status-success bg-status-success/5' :
              line.startsWith('-') ? 'text-status-danger bg-status-danger/5' : 'text-fg-secondary'
            }>{line || ' '}</div>
          ))}
        </pre>
      ) : (
        <pre className="bg-bg-panel/60 rounded-lg p-3 text-[11px] font-mono text-fg-secondary overflow-auto max-h-40 whitespace-pre-wrap break-all">
          {JSON.stringify(a.input, null, 2)}
        </pre>
      )}
      <input
        value={reason}
        onChange={e => setReason(e.target.value)}
        placeholder={t('chat.rejectReasonPlaceholder')}
        className="w-full glass border border-glass-border rounded-lg px-2 py-1.5 text-xs text-fg-primary outline-none focus:border-brand/40"
      />
      <div className="flex gap-2 mt-3 justify-end">
        <Button size="sm" variant="ghost" onClick={() => onDecide(a.approvalId, false, reason)}>{t('chat.reject')}</Button>
        <Button size="sm" onClick={() => onDecide(a.approvalId, true)}>{t('chat.approveExecution')}</Button>
      </div>
    </Card>
  );
}

function RunLiveView({
  goal,
  attachments,
  inherited,
  view,
  events,
  streamingText,
  fullFinal,
  thinking,
  reasoning,
  onReportNow,
  onDecide,
  onContinue,
}: {
  goal: string;
  attachments?: string[];
  inherited?: Array<{ goal: string; answer: string }>;
  view: ReturnType<typeof deriveRunView>;
  events: RunEventItem[];
  streamingText: string;
  fullFinal: string | null;
  /** 模型调用在途（思考计时）；null = 不在思考 / 已终态 */
  thinking?: { since: number; step: number } | null;
  /** 当前这一步的思考过程直播；没有（模型不输出思考过程）或不是同一步时为 null */
  reasoning?: ReasoningLive | null;
  onReportNow?: () => void;
  onDecide: (approvalId: string, approved: boolean, reason?: string) => void;
  onContinue?: () => void;
}) {
  const [openCards, setOpenCards] = useState<Set<string>>(new Set());
  const { t } = useI18n();
  const toggle = (id: string) => setOpenCards(prev => {
    const next = new Set(prev);
    next.has(id) ? next.delete(id) : next.add(id);
    return next;
  });

  const statusTag = view.runStatus
    ? <Tag variant={view.runStatus === 'completed' ? 'success' : view.runStatus === 'failed' ? 'danger' : 'info'}>{t(statusLabel(view.runStatus))}</Tag>
    : <Tag variant="info">{t('chat.statusRunning')}</Tag>;

  // 失败原因归类成人话：用户先看到"额度用完了"，原始报错另起一行（认不出的原样显示）
  const failureClass = view.runStatus === 'failed' ? classifyRunError(view.runError) : null;
  // 这几类失败是"外部条件"造成的，续接有意义（配额恢复 / 网络恢复 / 服务重启之后）
  const continueAfterFailure = failureClass === 'quota' || failureClass === 'network' || failureClass === 'timeout' || failureClass === 'interrupted';

  return (
    <div className="space-y-4">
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
      {/* 继承的提问气泡（分支线） */}
      {inherited?.map((b, i) => (
        <div key={`inh-${i}`} className="opacity-60 flex justify-end">
          <div className="max-w-[80%] bg-bg-raise text-fg-secondary rounded-3xl px-4 py-2 text-xs whitespace-pre-wrap break-words border border-glass-border/40 opacity-70">{b.goal}</div>
        </div>
      ))}
      {/* 目标 */}
      <div className="flex justify-end">
        <div className="max-w-[80%] bg-bg-raise text-fg-primary rounded-3xl px-5 py-3 text-sm whitespace-pre-wrap break-words border border-glass-border/50">{goal}</div>
      </div>
      <SentAttachments names={attachments} />

      {/* 执行过程（深度思考式：运行中实时展开，完成后折叠可回看） */}
      <ProcessSection liveView={view} defaultOpen={!view.runStatus} onReportNow={onReportNow} />

      {/* 等待可见：模型调用在途时显示"思考中 · N 秒"与思考过程直播 */}
      {thinking && !view.runStatus && <ThinkingIndicator since={thinking.since} reasoning={reasoning ?? null} />}
{/* 审批卡片 */}
      {view.pendingApprovals.map(a => (
        <PendingApprovalCard key={a.approvalId} a={a} onDecide={onDecide} />
      ))}

      {/* 创新①：流式直播中的回答 */}
      {streamingText && !view.finalContent && (
        <div className="flex justify-start">
          <div className="max-w-[85%] chat-bubble-ai text-sm leading-relaxed">
            <p className="text-sm text-fg-primary whitespace-pre-wrap break-words">{streamingText}<span className="animate-pulse">▍</span></p>
          </div>
        </div>
      )}

      {/* 最终回答 */}
      {(fullFinal ?? view.finalContent) && (
        <div className="flex justify-start">
          <div className="max-w-[85%] chat-bubble-ai text-sm leading-relaxed">
            <p className="text-sm text-fg-primary whitespace-pre-wrap break-words">{fullFinal ?? view.finalContent}</p>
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

      {/* 事件计数 */}
      {events.length > 0 && (
        <p className="text-center text-[10px] text-fg-disabled">
          {t('chat.eventCount', { count: events.length })} · {t('chat.toolCallsCount', { count: view.toolCards.length })}
        </p>
      )}
      {events.length === 0 && (
        <EmptyState title={t('chat.waitingEvents')} description={t('chat.waitingEventsDesc')} />
      )}
    </div>
  );
}
