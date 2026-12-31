import { useEffect, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Building2, Tag as TagIcon, Plus, X, Save, RefreshCw, AlertTriangle, Cpu, Sun, Moon, MoonStar, Monitor, Palette, Brain, Shield, FileText, FolderOpen, User, Type, Languages, Database } from 'lucide-react';
import { api } from '../api/client';
import { Card, Button, Input, Textarea, Tag, Select, Skeleton } from '../components/ui';
import { useTheme, type ThemeMode } from '../contexts/ThemeContext';
import { useI18n, LANGS, type Lang } from '../i18n';
import { EvolutionProposals } from '../components/EvolutionProposals';
import { buildText, deriveIdentity, processText, type Identity } from '../hooks/process-identity';

interface LlmProfile {
  profileId: string;
  name: string;
  provider: 'openai-compat' | 'anthropic';
  baseUrl: string;
  model: string;
  isActive: boolean;
  apiKeyMasked: string;
  hasApiKey: boolean;
  /** 自建 / 私有部署端点（可选）：该端点自带的 CA 证书（PEM） */
  caCert?: string | null;
  /** 自建 / 私有部署端点（可选）：随请求带上的额外请求体字段（思考档位 / 思考预算……） */
  extraBody?: Record<string, unknown> | null;
  /** 单价（可选，美元 / 百万 token）：填了才估算任务费用 */
  pricing?: LlmPricing | null;
}

interface LlmPricing {
  input: number;
  cachedInput?: number;
  output: number;
}

/** 配置里的单价 → 表单里的三项（字符串；没填就是空） */
function pricingFromProfile(pricing?: LlmPricing | null): { priceInput: string; priceCached: string; priceOutput: string } {
  return {
    priceInput: pricing?.input != null ? String(pricing.input) : '',
    priceCached: pricing?.cachedInput != null ? String(pricing.cachedInput) : '',
    priceOutput: pricing?.output != null ? String(pricing.output) : '',
  };
}

/**
 * 表单里的三项 → 要传给接口的单价。三项都空 = null（不估算 / 明确清掉）。
 * 填了就要输入价与输出价都有、且都是非负数；不合法抛错，由调用方提示（不发起保存）。
 */
function pricingFromForm(form: { priceInput: string; priceCached: string; priceOutput: string }): LlmPricing | null {
  const num = (s: string) => (s.trim() === '' ? null : Number(s));
  const input = num(form.priceInput);
  const cached = num(form.priceCached);
  const output = num(form.priceOutput);
  if (input === null && cached === null && output === null) return null;
  const valid = (n: number | null) => n === null || (Number.isFinite(n) && n >= 0);
  if (input === null || output === null || !valid(input) || !valid(output) || !valid(cached)) {
    throw new Error('pricing: input and output prices are required; all must be non-negative numbers');
  }
  return { input, ...(cached !== null ? { cachedInput: cached } : {}), output };
}

/** "思考档位"下拉的常用选项（'' = 不发送，用服务端默认）；配置里存了别的值时下拉里原样列出 */
const REASONING_EFFORTS = ['', 'none', 'low', 'medium', 'xhigh'] as const;
const REASONING_EFFORT_LABEL_KEYS: Record<string, string> = {
  '': 'settings.llm.reasoningEffort.unset',
  none: 'settings.llm.reasoningEffort.none',
  low: 'settings.llm.reasoningEffort.low',
  medium: 'settings.llm.reasoningEffort.medium',
  xhigh: 'settings.llm.reasoningEffort.xhigh',
};

/** 配置的额外请求体字段 → 表单里的两项（只认这两个键；类型不对的当作没有） */
function reasoningFromExtras(extra?: Record<string, unknown> | null): { reasoningEffort: string; reasoningBudget: string } {
  return {
    reasoningEffort: typeof extra?.reasoning_effort === 'string' ? extra.reasoning_effort : '',
    reasoningBudget: typeof extra?.reasoning_budget_tokens === 'number' ? String(extra.reasoning_budget_tokens) : '',
  };
}

/** 下拉的选项：常用几档 + （配置里存了别的档位时）原样列出那个值，不让它显示成别的档 */
function effortOptions(current: string): string[] {
  const known = REASONING_EFFORTS as readonly string[];
  return current && !known.includes(current) ? [...known, current] : [...known];
}

/**
 * 表单里的两项 → 配置的额外请求体字段。只管这两个键，配置里别的键原样保留（表单看不到它们，不能悄悄丢掉）。
 * 预算不合法时抛错，由调用方提示（不发起保存）。
 */
function extrasFromForm(
  form: { reasoningEffort: string; reasoningBudget: string },
  existing?: Record<string, unknown> | null,
): Record<string, unknown> | null {
  const out: Record<string, unknown> = { ...(existing ?? {}) };
  delete out.reasoning_effort;
  delete out.reasoning_budget_tokens;
  if (form.reasoningEffort) {
    out.reasoning_effort = form.reasoningEffort;
    const text = form.reasoningBudget.trim();
    // 关闭思考时不带预算（带着没有意义，有的端点还会拒收）
    if (form.reasoningEffort !== 'none' && text) {
      const budget = Number(text);
      if (!Number.isInteger(budget) || budget < 0) throw new Error('reasoning budget must be a non-negative integer');
      out.reasoning_budget_tokens = budget;
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

interface ConfigState {
  port: number;
  llmBaseUrl: string;
  llmModel: string;
  llmApiKey: string;
  llmProfileId?: string;
  llmProfileName?: string;
  demoMode: boolean;
  skillsDir: string;
  sandboxMode: string;
  maxConcurrentTasks: number;
  maxConcurrentAgentsPerTask: number;
}

interface CompanyProfile {
  version: number;
  companyName: string;
  industries: string[];
  coreBusinesses: string[];
  focusKeywords: string[];
  excludeKeywords: string[];
  policyTypes: { keep: string[]; exclude: string[] };
  description: string;
  updatedAt: string;
}

const sections = ['models', 'execution', 'workspaces', 'memory', 'profile', 'appearance', 'platform'];

export default function SettingsPage() {
  const [params] = useSearchParams();
  const section = params.get('section') ?? '';
  const current = sections.includes(section) ? section : 'models';
  const [loadFailed, setLoadFailed] = useState(false);
  const [budgetReady, setBudgetReady] = useState(false);
  const [prefsReady, setPrefsReady] = useState(false);
  const [prefsBusy, setPrefsBusy] = useState(false);
  const [prefsError, setPrefsError] = useState('');
  const [verify, setVerify] = useState(false);
  const [verifyBusy, setVerifyBusy] = useState(false);
  const { t, lang, setLang } = useI18n();
  const [config, setConfig] = useState<ConfigState | null>(null);
  // 平台版本：与健康接口同源（侧边栏也是这么读的）— 此前这里写死 v2.4.0，早已与实际版本不符
  const [version, setVersion] = useState('…');
  // 进程身份（2026-12-25）：构建 + 进程两行；老版本的服务没有这些字段 → null，不显示
  const [identity, setIdentity] = useState<Identity | null>(null);
  const [profiles, setProfiles] = useState<LlmProfile[]>([]);
  const latestProfiles = useRef<{ items: LlmProfile[]; activeProfileId: string } | null>(null);
  const [selectedProfileId, setSelectedProfileId] = useState<string>('');
  const [llmForm, setLlmForm] = useState({
    profileId: '', name: '', provider: 'openai-compat' as 'openai-compat' | 'anthropic', baseUrl: '', model: '', apiKey: '', setActive: true,
    caCert: '', reasoningEffort: '', reasoningBudget: '', priceInput: '', priceCached: '', priceOutput: '',
  });
  const [llmMessage, setLlmMessage] = useState('');
  const [profile, setProfile] = useState<Record<string, any> | null>(null);
  const [profileForm, setProfileForm] = useState<Record<string, any>>({});
  const [profileMessage, setProfileMessage] = useState('');
  const [loading, setLoading] = useState(true);
  const [fontScale, setFontScale] = useState(() => {
    if (typeof window === 'undefined') return 1;
    const saved = localStorage.getItem('coral.fontScale');
    if (saved) {
      document.documentElement.style.setProperty('--font-scale', saved);
      return parseFloat(saved);
    }
    return 1;
  });
  const [saving, setSaving] = useState(false);
  // 个性化（6 维度，默认全关）
  const [personalization, setPersonalization] = useState<{
    settings: { interestTags: boolean; styleAdaptive: boolean; rhythmAware: boolean; knowledgeGraph: boolean; proactive: boolean; implicitPrefs: boolean };
  }>({ settings: { interestTags: false, styleAdaptive: false, rhythmAware: false, knowledgeGraph: false, proactive: false, implicitPrefs: false } });
  // 运行预算（用户可调 — data/run-budget.json，对新 run 生效）
  const [runBudget, setRunBudget] = useState<{
    draftTokens: string; draftSteps: string; draftAskTimeout: string; draftSpawns: string;
    effectiveTokens: number; effectiveSteps: number; effectiveAskTimeout: number; effectiveSpawns: number;
    saving: boolean; saved: boolean; error: string;
  }>({ draftTokens: '', draftSteps: '', draftAskTimeout: '', draftSpawns: '', effectiveTokens: 1_000_000, effectiveSteps: 40, effectiveAskTimeout: 0, effectiveSpawns: 16, saving: false, saved: false, error: '' });
  const wan = (n: number) => lang === 'en'
    ? (n >= 1_000_000 && n % 1_000_000 === 0 ? `${n / 1_000_000}M` : String(n))
    : (n >= 10000 ? `${(n / 10000).toFixed(0)}万` : String(n));
  const saveRunBudget = async () => {
    setRunBudget(b => ({ ...b, saving: true, saved: false, error: '' }));
    try {
      const r = await api.saveRunBudget({
        maxTokens: runBudget.draftTokens.trim() === '' ? null : Number(runBudget.draftTokens),
        maxSteps: runBudget.draftSteps.trim() === '' ? null : Number(runBudget.draftSteps),
        askUserTimeoutMin: runBudget.draftAskTimeout.trim() === '' ? 0 : Number(runBudget.draftAskTimeout),
        maxSpawns: runBudget.draftSpawns.trim() === '' ? null : Number(runBudget.draftSpawns),
      });
      setRunBudget(b => ({
        ...b, saving: false, saved: true, error: '',
        effectiveTokens: r.effective?.maxTokens ?? b.effectiveTokens,
        effectiveSteps: r.effective?.maxSteps ?? b.effectiveSteps,
        effectiveAskTimeout: r.effective?.askUserTimeoutMin ?? b.effectiveAskTimeout,
        effectiveSpawns: r.effective?.maxSpawns ?? b.effectiveSpawns,
      }));
      setTimeout(() => setRunBudget(b => ({ ...b, saved: false })), 2500);
    } catch (err: any) {
      setRunBudget(b => ({ ...b, saving: false, error: err?.message ?? t('settings.common.saveFailed') }));
    }
  };
  // M1-10：工作区管理
  const [fileApproval, setFileApproval] = useState<boolean>();
  const [fileBusy, setFileBusy] = useState(false);
  const [fileError, setFileError] = useState('');
  const [workspaces, setWorkspaces] = useState<Array<{ id: string; name: string; dir: string; permission: string }>>([]);
  const [activeWsId, setActiveWsId] = useState<string | null>(null);
  const [wsForm, setWsForm] = useState({ name: '', dir: '', permission: 'ask' });
  const [wsMessage, setWsMessage] = useState('');
  // 创新③：长期记忆
  // trustMarked：文件头部是否真有信任标记。没有标记的旧文件按已审对待，但并不是人审过的 — 界面不冒充"已审"
  const [memoryFiles, setMemoryFiles] = useState<Array<{ name: string; size: number; modifiedAt: string; trust?: 'unreviewed' | 'reviewed'; trustMarked?: boolean; source?: 'external' }>>([]);
  // 使用统计（命中/疑似误导/陈旧 — 只标记不处置，处置权留给人）
  const [memoryUsage, setMemoryUsage] = useState<Record<string, { useCount: number; misleads: number; idleDays: number | null; flagged: boolean; stale: boolean }>>({});
  const [memoryName, setMemoryName] = useState('');
  const [memoryContent, setMemoryContent] = useState('');

  const loadAll = async () => {
    latestProfiles.current = null;
    const [configRes, initialProfiles, profileRes, healthRes] = await Promise.all([
      api.config(),
      api.listLlmConfigs(),
      api.getUserProfile(),
      api.health().catch(() => null),
    ]);
    setConfig(configRes);
    if (healthRes?.version) setVersion(healthRes.version);
    setIdentity(deriveIdentity(healthRes));
    const llmRes = latestProfiles.current ?? initialProfiles;
    const items: LlmProfile[] = llmRes.items || [];
    setProfiles(items);
    const active = items.find(p => p.profileId === llmRes.activeProfileId) || items[0];
    if (active) {
      setSelectedProfileId(active.profileId);
      fillFormFromProfile(active);
    }
    setProfile(profileRes);
    setProfileForm(profileRes);
  };

  const loadMemory = async () => {
    try {
      const res = await api.listMemory();
      setMemoryFiles(res.items ?? []); setMemoryUsage(Object.fromEntries((res.usage ?? []).map((u: any) => [u.name, u])));
      if (res.entities) setEntityState(s => ({ ...s, enabled: res.entities.enabled, active: res.entities.active, threshold: res.entities.threshold, entityCount: res.entities.entityCount }));
    } catch { /* 静默 */ }
  };
  const reloadMemoryFiles = loadMemory;
  // 记忆实体索引（B5）：状态 + 存量补建
  const [entityState, setEntityState] = useState<{ enabled: boolean; active: boolean; threshold: number; entityCount: number }>({ enabled: true, active: false, threshold: 8, entityCount: 0 });
  const [entityBackfilling, setEntityBackfilling] = useState(false);
  const runEntityBackfill = async () => {
    setEntityBackfilling(true);
    try {
      const r = await api.backfillMemoryEntities();
      setAuditMsg(t('settings.memory.entityDone', { f: r.files, e: r.entities }));
      await loadMemory();
    } catch (err: any) { setAuditMsg(err.message); }
    finally { setEntityBackfilling(false); }
  };
  // 离线对账（Dreaming）：对照历史轨迹核对记忆 — 矛盾生成改写提议（进演化队列人审）
  const [auditBusy, setAuditBusy] = useState(false);
  const [auditMsg, setAuditMsg] = useState('');
  const runMemoryAudit = async () => {
    setAuditBusy(true);
    setAuditMsg('');
    try {
      const r = await api.auditMemory();
      setAuditMsg(r.skipped
        ? r.skipped
        : t('settings.memory.auditDone', { a: r.audited, c: r.contradictory, p: r.proposals }));
    } catch (err: any) { setAuditMsg(err.message); }
    finally { setAuditBusy(false); }
  };
  const loadWorkspaces = async () => {
    try {
      const res = await api.listWorkspaces();
      setWorkspaces(res.items ?? []);
      setActiveWsId(res.activeId ?? null);
      setFileApproval(res.autoApproveFiles);
      setFileError('');
    } catch { setFileError(t('settings.ws.unavailable')); }
  };
  const changeFileApproval = async (value: boolean | { id: string; permission: string }) => {
    setFileBusy(true);
    setFileError('');
    try {
      if (typeof value === 'boolean') {
        const result = await api.setFileApproval(value);
        setFileApproval(result.autoApproveFiles);
      } else {
        const saved = await api.updateWorkspace(value.id, { permission: value.permission });
        setWorkspaces(prev => prev.map(w => w.id === value.id ? saved : w));
      }
    } catch (err: any) { setFileError(err?.message || t('settings.ws.unavailable')); }
    finally { setFileBusy(false); }
  };
  const handleCreateWorkspace = async () => {
    setWsMessage('');
    try {
      await api.createWorkspace({ name: wsForm.name, dir: wsForm.dir, permission: wsForm.permission });
      setWsForm({ name: '', dir: '', permission: 'ask' });
      await loadWorkspaces();
      setWsMessage(t('settings.ws.created'));
    } catch (err: any) { setWsMessage(err.message); }
  };
  const handleActivateWorkspace = async (id: string) => {
    try { await api.activateWorkspace(id); await loadWorkspaces(); } catch (err: any) { setWsMessage(err.message); }
  };
  const handleDeleteWorkspace = async (id: string) => {
    if (!confirm(t('settings.ws.deleteConfirm'))) return;
    try { await api.deleteWorkspace(id); await loadWorkspaces(); } catch (err: any) { setWsMessage(err.message); }
  };

  const openMemoryFile = async (name: string) => {
    try {
      const r = await api.getMemory(name);
      setMemoryName(name);
      setMemoryContent(r.content ?? '');
    } catch (err: any) { alert(err.message); }
  };
  // 记忆多选合并（LLM 全保留整理）：勾选 ≥2 个文件 → 可选目标名（默认第一个）→ 合并
  const [mergeSel, setMergeSel] = useState<Set<string>>(new Set());
  const [mergeTarget, setMergeTarget] = useState('');
  const [merging, setMerging] = useState(false);
  const [mergeMsg, setMergeMsg] = useState('');
  const doMergeMemory = async () => {
    const names = [...mergeSel];
    if (names.length < 2) return;
    const target = mergeTarget.trim() || names[0];
    if (!confirm(t('settings.memory.mergeConfirm', { n: names.length, target }))) return;
    setMerging(true);
    setMergeMsg('');
    try {
      // 先预演、再落盘（C7）：真的调模型出一份合并稿并给报告——没过预演就不落盘；有要提醒的让用户看过再决定。
      // 落盘时带上的就是预演看过的这一稿（不带的话模型会再写一份，未必一样）
      const pre = await api.previewMemoryMerge(names, mergeTarget.trim() || undefined);
      if (pre.preview.verdict === 'reject') {
        setMergeMsg('✗ ' + t('settings.memory.mergePreviewReject', { problems: pre.preview.problems.join('；') }));
        return;
      }
      if (pre.preview.verdict === 'warn'
        && !confirm(t('settings.memory.mergePreviewWarn', { warnings: pre.preview.warnings.join('\n') }))) return;
      const r = await api.mergeMemory(names, mergeTarget.trim() || undefined, { merged: pre.merged });
      setMergeMsg(t('settings.memory.mergeDone', { target: r.merged, n: r.removed.length }));
      setMergeSel(new Set());
      // 不再每次勾选都清空 target（用户可能已输入自定义名）
      const res = await api.listMemory();
      setMemoryFiles(res.items ?? []); setMemoryUsage(Object.fromEntries((res.usage ?? []).map((u: any) => [u.name, u])));
      if (res.entities) setEntityState(s => ({ ...s, enabled: res.entities.enabled, active: res.entities.active, threshold: res.entities.threshold, entityCount: res.entities.entityCount }));
      setMemoryName(r.merged);
      try {
        setMemoryContent((await api.getMemory(r.merged)).content ?? '');
      } catch { /* 二段请求失败不影响成功提示（合并已落盘） */ }
    } catch (err: any) {
      setMergeMsg('✗ ' + err.message);
    } finally {
      setMerging(false);
    }
  };
  // 撤销最近一次合并（手动合并与自动整理都算）：被并入的文件从备份恢复，目标文件回到合并前
  const [undoing, setUndoing] = useState(false);
  const doUndoMerge = async () => {
    if (!confirm(t('settings.memory.undoConfirm'))) return;
    setUndoing(true);
    setMergeMsg('');
    try {
      const r = await api.undoMemoryMerge();
      if (!r.undone) { setMergeMsg(t('settings.memory.undoNone')); return; }
      setMergeMsg(t('settings.memory.undoDone', { target: r.target, n: r.restored.length, skipped: r.skipped.length }));
      setMergeSel(new Set());
      const res = await api.listMemory();
      setMemoryFiles(res.items ?? []); setMemoryUsage(Object.fromEntries((res.usage ?? []).map((u: any) => [u.name, u])));
      if (res.entities) setEntityState(s => ({ ...s, enabled: res.entities.enabled, active: res.entities.active, threshold: res.entities.threshold, entityCount: res.entities.entityCount }));
      setMemoryName(r.target);
      try {
        setMemoryContent((await api.getMemory(r.target)).content ?? '');
      } catch { /* 二段请求失败不影响成功提示（撤销已落盘） */ }
    } catch (err: any) {
      setMergeMsg('✗ ' + err.message);
    } finally {
      setUndoing(false);
    }
  };
  const saveMemoryFile = async () => {
    if (!memoryName) return;
    try {
      await api.saveMemory(memoryName, memoryContent);
      await reloadMemoryFiles();
      alert(t('settings.memory.saved'));
    } catch (err: any) { alert(err.message); }
  };
  const deleteMemoryFile = async (name: string) => {
    if (!confirm(t('settings.memory.deleteConfirm', { name }))) return;
    try { await api.deleteMemory(name); if (memoryName === name) { setMemoryName(''); setMemoryContent(''); } await reloadMemoryFiles(); }
    catch (err: any) { alert(err.message); }
  };
  // 人工盖章：把一条记忆标为"用户已确认"（模型侧的 memory_review 必须经人工审批；这是人不经过模型的直接入口）
  const reviewMemoryFile = async (name: string) => {
    if (!confirm(t('settings.memory.reviewConfirm', { name }))) return;
    try {
      await api.reviewMemory(name);
      await reloadMemoryFiles();
      setMergeMsg(t('settings.memory.reviewDone', { name }));
    } catch (err: any) { setMergeMsg('✗ ' + err.message); }
  };

  const loadSettings = () => {
    setLoading(true);
    setLoadFailed(false);
    loadAll().catch(() => setLoadFailed(true)).finally(() => setLoading(false));
  };

  const loadBudget = () => {
    api.getRunBudget().then(r => {
      setVerify((r.verificationEnabled ?? r.effective?.verificationEnabled) === true);
      setBudgetReady(true);
      setRunBudget(b => ({
        ...b,
        error: '',
        draftTokens: r.maxTokens != null ? String(r.maxTokens) : '',
        draftSteps: r.maxSteps != null ? String(r.maxSteps) : '',
        draftAskTimeout: r.askUserTimeoutMin ? String(r.askUserTimeoutMin) : '',
        // 0 是有效设置（不允许派生）：只有 null / undefined 才显示为空
        draftSpawns: r.maxSpawns != null ? String(r.maxSpawns) : '',
        effectiveTokens: r.effective?.maxTokens ?? b.effectiveTokens,
        effectiveSteps: r.effective?.maxSteps ?? b.effectiveSteps,
        effectiveSpawns: r.effective?.maxSpawns ?? b.effectiveSpawns,
      }));
    }).catch(() => setRunBudget(b => ({ ...b, error: t('settings.loadFailed') })));
  };

  const loadPrefs = () => {
    api.getPersonalization().then(r => {
      setPersonalization({ settings: r.settings });
      setPrefsReady(true);
      setPrefsError('');
    }).catch(() => setPrefsError(t('settings.loadFailed')));
  };
  const changePref = async (key?: string) => {
    if (!key && !window.confirm(t('settings.resetConfirm'))) return;
    setPrefsBusy(true);
    setPrefsError('');
    try {
      if (key) {
        const next = !personalization.settings[key as keyof typeof personalization.settings];
        const response = await api.savePersonalization({ [key]: next });
        setPersonalization({ settings: response.settings });
      } else await api.resetPersonalization();
    } catch (err: any) { setPrefsError(err.message || t('settings.common.saveFailed')); }
    finally { setPrefsBusy(false); }
  };

  useEffect(() => {
    loadSettings();
    loadMemory();
    loadWorkspaces();
    loadBudget();
    loadPrefs();
    // 只更新生效状态，切换模型不替换正在编辑的表单。
    const changed = (event: Event) => {
      const next = (event as CustomEvent).detail;
      latestProfiles.current = next;
      setProfiles(next.items);
      setLlmMessage('');
      setLlmForm(p => p.profileId ? { ...p, setActive: p.profileId === next.activeProfileId } : p);
    };
    window.addEventListener('coral:models-changed', changed);
    return () => window.removeEventListener('coral:models-changed', changed);
  }, []);

  const EMPTY_SELF_HOSTED = { caCert: '', reasoningEffort: '', reasoningBudget: '', priceInput: '', priceCached: '', priceOutput: '' };

  const fillFormFromProfile = (p: LlmProfile) => {
    setLlmForm({
      profileId: p.profileId, name: p.name, provider: p.provider ?? 'openai-compat', baseUrl: p.baseUrl, model: p.model, apiKey: '', setActive: p.isActive,
      caCert: p.caCert ?? '', ...reasoningFromExtras(p.extraBody), ...pricingFromProfile(p.pricing),
    });
  };

  const handleSelectProfile = (id: string) => {
    setSelectedProfileId(id);
    const p = profiles.find(x => x.profileId === id);
    if (p) { fillFormFromProfile(p); setLlmMessage(''); }
  };

  const handleNewProfile = () => {
    setSelectedProfileId('');
    setLlmForm({
      profileId: '', name: '', provider: 'openai-compat', baseUrl: '', model: '', apiKey: '', setActive: true,
      ...EMPTY_SELF_HOSTED,
    });
    setLlmMessage(t('settings.llm.switchedToNew'));
  };

  const selectedProfile = profiles.find(p => p.profileId === llmForm.profileId);
  const showProfiles = (res: { items: LlmProfile[]; activeProfileId: string }, selected = res.activeProfileId) => {
    const next = res.items.find(p => p.profileId === selected) ?? res.items[0];
    if (next) { setSelectedProfileId(next.profileId); fillFormFromProfile(next); }
    else handleNewProfile();
    window.dispatchEvent(new CustomEvent('coral:models-changed', { detail: res }));
  };

  const handleSaveLlm = async () => {
    if (!llmForm.name.trim() || !llmForm.baseUrl.trim() || !llmForm.model.trim()) {
      setLlmMessage(t('settings.llm.required'));
      return;
    }
    let endpoint: URL;
    try {
      endpoint = new URL(llmForm.baseUrl.trim());
      if (!['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password) throw new Error();
    } catch { setLlmMessage(t('settings.llm.invalidEndpoint')); return; }
    if (selectedProfile?.hasApiKey && !llmForm.apiKey.trim()) {
      let origin: string | undefined;
      try { origin = new URL(selectedProfile.baseUrl).origin; } catch { /* 旧配置也允许改正 */ }
      if (origin !== endpoint.origin && !confirm(t('settings.llm.reuseKey', { origin: endpoint.origin }))) return;
    }
    let extraBody: Record<string, unknown> | null;
    try {
      extraBody = extrasFromForm(llmForm, profiles.find(p => p.profileId === llmForm.profileId)?.extraBody);
    } catch {
      setLlmMessage(t('settings.llm.budgetInvalid'));
      return;
    }
    let pricing: LlmPricing | null;
    try {
      pricing = pricingFromForm(llmForm);
    } catch {
      setLlmMessage(t('settings.llm.pricingInvalid'));
      return;
    }
    setSaving(true); setLlmMessage('');
    try {
      const res = await api.saveLlmConfig({
        profileId: llmForm.profileId || undefined,
        name: llmForm.name.trim(),
        provider: llmForm.provider,
        baseUrl: llmForm.baseUrl.trim(),
        model: llmForm.model.trim(),
        apiKey: llmForm.apiKey.trim() || undefined,
        setActive: llmForm.setActive,
        // 自建 / 私有部署端点的三项：表单里是什么就传什么（清空 = 明确清掉）
        caCert: llmForm.caCert.trim() || null,
        extraBody,
        // 单价：三项都空 = null（明确清掉），不传的话服务端会保留原值
        pricing,
      });
      showProfiles(res, res.savedProfileId ?? llmForm.profileId ?? res.activeProfileId);
      setLlmMessage(t('settings.llm.saved'));
    } catch (err: any) {
      setLlmMessage(err.message || t('settings.common.saveFailed'));
    } finally { setSaving(false); }
  };

  const handleActivateLlm = async () => {
    if (!llmForm.profileId) return setLlmMessage(t('settings.llm.saveFirst'));
    setSaving(true);
    try {
      const res = await api.activateLlmConfig(llmForm.profileId);
      showProfiles(res);
      setLlmMessage(t('settings.llm.activated'));
    } catch (err: any) { setLlmMessage(err.message); } finally { setSaving(false); }
  };

  const handleDeleteLlm = async () => {
    if (!llmForm.profileId) return setLlmMessage(t('settings.llm.nothingToDelete'));
    if (!confirm(t('settings.llm.confirmRemoval', { name: selectedProfile?.name ?? llmForm.name }))) return;
    setSaving(true);
    try {
      const res = await api.deleteLlmConfig(llmForm.profileId);
      showProfiles(res);
      setLlmMessage(t('settings.llm.deleted'));
    } catch (err: any) { setLlmMessage(err.message); } finally { setSaving(false); }
  };

  const handleSaveProfile = async () => {
    if (!profileForm.name) return setProfileMessage(t('settings.profile.nameRequired'));
    setSaving(true); setProfileMessage('');
    try {
      const res = await api.putUserProfile(profileForm);
      setProfile(res);
      setProfileForm(res);
      setProfileMessage(t('settings.profile.saved', { version: res.version }));
    } catch (err: any) { setProfileMessage(err.message); } finally { setSaving(false); }
  };

  const handleResetProfile = async () => {
    if (!confirm(t('settings.profile.resetConfirm'))) return;
    setSaving(true);
    try {
      const res = await api.resetUserProfile();
      setProfile(res); setProfileForm(res);
      setProfileMessage(t('settings.profile.resetDone'));
    } catch (err: any) { setProfileMessage(err.message); } finally { setSaving(false); }
  };

  if (loading) return <div className="p-8"><Skeleton height="h-8" width="w-48" className="mb-6" /><Skeleton height="h-64" /></div>;

  if (loadFailed) return <div className="work-page">
    <div role="alert" className="work-error">{t('settings.loadFailed')}<button onClick={loadSettings}>{t('tasks.retry')}</button></div>
  </div>;

  const personalizationItems = [
    { key: 'interestTags', label: t('settings.personalization.interestTags.label'), desc: t('settings.personalization.interestTags.desc') },
    { key: 'styleAdaptive', label: t('settings.personalization.styleAdaptive.label'), desc: t('settings.personalization.styleAdaptive.desc') },
    { key: 'rhythmAware', label: t('settings.personalization.rhythmAware.label'), desc: t('settings.personalization.rhythmAware.desc') },
    { key: 'knowledgeGraph', label: t('settings.personalization.knowledgeGraph.label'), desc: t('settings.personalization.knowledgeGraph.desc') },
    { key: 'proactive', label: t('settings.personalization.proactive.label'), desc: t('settings.personalization.proactive.desc') },
    { key: 'implicitPrefs', label: t('settings.personalization.implicitPrefs.label'), desc: t('settings.personalization.implicitPrefs.desc') },
  ];

  return (
    <div className="work-page">
      <header className="work-heading"><h1>{t('settings.title')}</h1></header>
      <EvolutionProposals kinds={['profile_update', 'memory_rewrite']} />
      <div className="settings-grid">
        <nav aria-label={t('settings.categories')}>
          {sections.map(key => <Link key={key} to={'?section=' + key} aria-current={current === key ? 'page' : undefined}>
            {t('settings.section.' + key)}
          </Link>)}
        </nav>
        <div className="min-w-0">
          {config?.demoMode && <p className="flex items-center gap-2 text-status-warn text-sm mb-6">
            <AlertTriangle className="w-4 h-4 shrink-0" />{t('dashboard.demo')}
          </p>}
      <section hidden={current !== 'appearance'}>
      <ThemeSettingsCard />

      {/* 字体大小调节 */}
      <Card className="mb-6">
        <h2 className="font-heading font-semibold text-fg-primary mb-4 flex items-center gap-2">
          <Type className="w-5 h-5" /> {t('settings.font.title')}
        </h2>
        <div className="flex items-center gap-4">
          <input
            type="range"
            min="0.85"
            max="1.3"
            step="0.05"
            value={typeof window !== 'undefined' ? document.documentElement.style.getPropertyValue('--font-scale') || '1' : '1'}
            onChange={(e) => {
              const val = e.target.value;
              document.documentElement.style.setProperty('--font-scale', val);
              localStorage.setItem('coral.fontScale', val);
              setFontScale(parseFloat(val));
            }}
            className="flex-1 accent-[rgb(var(--brand))]"
          />
          <span className="text-sm text-fg-secondary w-16 text-right">
            {Math.round(fontScale * 100)}%
          </span>
        </div>
        <p className="text-xs text-fg-muted mt-2">{t('settings.font.desc')}</p>
      </Card>

      {/* 界面语言 */}
      <Card className="mb-6">
        <h2 className="font-heading font-semibold text-fg-primary mb-4 flex items-center gap-2">
          <Languages className="w-5 h-5" /> {t('settings.lang.title')}
        </h2>
        <p className="text-xs text-fg-muted mb-4">{t('settings.lang.desc')}</p>
        <div className="flex gap-3">
          {LANGS.map(l => (
            <button
              key={l.id}
              type="button"
              onClick={() => setLang(l.id as Lang)}
              className={`px-4 py-2 rounded-lg border text-sm cursor-pointer transition-colors ${
                lang === l.id
                  ? 'border-brand bg-brand-soft text-brand font-medium'
                  : 'border-glass-border text-fg-secondary hover:border-glass-borderStrong hover:text-fg-primary'
              }`}
            >
              {l.label}
            </button>
          ))}
        </div>
      </Card>

      </section>
      <section hidden={current !== 'profile'}>
      {/* 个性化（6 维度"越用越懂你"，默认全关） */}
      <Card className="mb-6">
        <h2 className="font-heading font-semibold text-fg-primary mb-4 flex items-center gap-2">
          <Brain className="w-5 h-5" /> {t('settings.personalization.title')}
        </h2>
        <p className="text-xs text-fg-muted mb-4">{t('settings.personalization.desc')}</p>
        {prefsError && <div role="alert" className="work-error">
          {prefsError}{!prefsReady && <button onClick={loadPrefs}>{t('tasks.retry')}</button>}
        </div>}
        <div className="space-y-3">
          {personalizationItems.map(item => (
            <div key={item.key} className="flex items-start justify-between gap-4 p-3 rounded-lg border border-glass-border/50 hover:border-brand/20 transition-colors">
              <div className="flex-1 min-w-0">
                <p className="text-sm text-fg-primary font-medium">{item.label}</p>
                <p className="text-xs text-fg-muted mt-0.5">{item.desc}</p>
              </div>
              <button
                role="switch" aria-label={item.label} disabled={!prefsReady || prefsBusy}
                aria-checked={Boolean(personalization.settings[item.key as keyof typeof personalization.settings])}
                onClick={() => void changePref(item.key)}
                className={`shrink-0 w-10 h-5 rounded-full transition-colors relative ${personalization.settings[item.key as keyof typeof personalization.settings] ? 'bg-brand' : 'bg-fg-disabled/30'}`}
              >
                <span className={`absolute top-0.5 w-4 h-4 rounded-full bg-white shadow transition-all ${personalization.settings[item.key as keyof typeof personalization.settings] ? 'left-5' : 'left-0.5'}`} />
              </button>
            </div>
          ))}
        </div>
        <div className="flex items-center gap-3 mt-4">
          <Button variant="ghost" disabled={!prefsReady || prefsBusy} onClick={() => void changePref()}>{t('settings.personalization.reset')}</Button>
          <span className="text-xs text-fg-muted">{t('settings.personalization.resetDesc')}</span>
        </div>
      </Card>

      </section>
      <section hidden={current !== 'execution'}>
      <fieldset disabled={!budgetReady} className="min-w-0">
      {/* 运行预算（用户可调 — 每个 run 的 token/步数上限） */}
      <Card className="mb-6">
        <h2 className="font-heading font-semibold text-fg-primary mb-4 flex items-center gap-2">
          <Cpu className="w-5 h-5" /> {t('settings.budget.title')}
        </h2>
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
          <div>
            <label className="text-xs text-fg-muted mb-1 block">{t('settings.budget.tokenLabel')}</label>
            <Input
              type="number"
              value={runBudget.draftTokens}
              disabled={runBudget.saving}
              onChange={e => setRunBudget(b => ({ ...b, draftTokens: e.target.value }))}
              placeholder={t('settings.budget.defaultPlaceholder', { v: wan(runBudget.effectiveTokens) })}
            />
            <p className="text-[11px] text-fg-muted mt-1">{t('settings.budget.tokenHint')}</p>
          </div>
          <div>
            <label className="text-xs text-fg-muted mb-1 block">{t('settings.budget.stepLabel')}</label>
            <Input
              type="number"
              value={runBudget.draftSteps}
              disabled={runBudget.saving}
              onChange={e => setRunBudget(b => ({ ...b, draftSteps: e.target.value }))}
              placeholder={t('settings.budget.defaultPlaceholder', { v: runBudget.effectiveSteps })}
            />
            <p className="text-[11px] text-fg-muted mt-1">{t('settings.budget.stepHint')}</p>
          </div>
          <div>
            <label className="text-xs text-fg-muted mb-1 block">{t('settings.budget.askTimeoutLabel')}</label>
            <Input
              type="number"
              value={runBudget.draftAskTimeout}
              disabled={runBudget.saving}
              onChange={e => setRunBudget(b => ({ ...b, draftAskTimeout: e.target.value }))}
              placeholder={t('settings.budget.askTimeoutPlaceholder', { v: runBudget.effectiveAskTimeout })}
            />
            <p className="text-[11px] text-fg-muted mt-1">{t('settings.budget.askTimeoutHint')}</p>
          </div>
          <div>
            <label className="text-xs text-fg-muted mb-1 block">{t('settings.budget.spawnLabel')}</label>
            <Input
              type="number"
              min={0}
              max={64}
              value={runBudget.draftSpawns}
              disabled={runBudget.saving}
              onChange={e => setRunBudget(b => ({ ...b, draftSpawns: e.target.value }))}
              placeholder={t('settings.budget.defaultPlaceholder', { v: runBudget.effectiveSpawns })}
            />
            <p className="text-[11px] text-fg-muted mt-1">{t('settings.budget.spawnHint')}</p>
          </div>
        </div>
        <div className="flex items-center gap-2 mt-3">
          <label className="flex items-center gap-1.5 text-xs cursor-pointer">
            <input
              type="checkbox"
              className="accent-brand cursor-pointer"
              aria-label={t('settings.budget.verifyLabel')}
              checked={verify} disabled={!budgetReady || verifyBusy || runBudget.saving}
              onChange={async e => {
                const next = e.target.checked;
                setVerifyBusy(true);
                setRunBudget(b => ({ ...b, error: '', saved: false }));
                try {
                  const r = await api.saveRunBudget({ verificationEnabled: next });
                  setVerify(r.verificationEnabled === true);
                } catch (err: any) { setRunBudget(b => ({ ...b, error: err.message || t('settings.common.saveFailed') })); }
                finally { setVerifyBusy(false); }
              }}
            />
            {t('settings.budget.verifyLabel')}
          </label>
          <span className="text-[11px] text-fg-muted">{t('settings.budget.verifyHint')}</span>
        </div>
        <div className="flex items-center gap-3 mt-3">
          <Button onClick={saveRunBudget} disabled={!budgetReady || verifyBusy || runBudget.saving}>
            {runBudget.saving ? t('settings.budget.saving') : t('settings.budget.save')}
          </Button>
          {runBudget.saved && <span className="text-xs text-status-success">{t('settings.budget.saved')}</span>}
          {runBudget.error && <span className="text-xs text-status-danger">{runBudget.error}</span>}
          <span className="text-xs text-fg-muted ml-auto">
            {t('settings.budget.current', { tokens: wan(runBudget.effectiveTokens), steps: runBudget.effectiveSteps, spawns: runBudget.effectiveSpawns })}
          </span>
        </div>
        <p className="text-xs text-fg-muted mt-2">{t('settings.budget.desc')}</p>
      </Card>

      </fieldset>
      {!budgetReady && runBudget.error && <button className="mb-4 text-sm underline" onClick={loadBudget}>{t('tasks.retry')}</button>}
      <OutboundPolicyCard />
      </section>
      <section hidden={current !== 'models'}>

      <Card className="mb-6">
        <h2 className="font-heading font-semibold text-fg-primary mb-4 flex items-center gap-2">
          <Cpu className="w-5 h-5" /> {t('settings.llm.title')}
        </h2>
        <fieldset disabled={saving} className="min-w-0">
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mb-4">
          <div>
            <label htmlFor="model-savedProfiles" className="block text-xs text-fg-muted mb-1">{t('settings.llm.savedProfiles')}</label>
            <Select id="model-savedProfiles" value={selectedProfileId} onChange={e => handleSelectProfile(e.target.value)}>
              {!selectedProfileId && <option value="">{t('settings.llm.new')}</option>}
              {profiles.map(p => (
                <option key={p.profileId} value={p.profileId}>
                  {p.name} {p.isActive ? t('settings.llm.activeSuffix') : ''}
                </option>
              ))}
            </Select>
          </div>
          <ConfigItem label={t('settings.llm.demoMode')} value={config?.demoMode ? t('settings.llm.demoOn') : t('settings.llm.demoOff')} />
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div>
            <label htmlFor="model-name" className="block text-xs text-fg-muted mb-1">{t('settings.llm.name')}</label>
            <Input id="model-name" value={llmForm.name} onChange={e => setLlmForm(p => ({ ...p, name: e.target.value }))} placeholder={t('settings.llm.nameHint')} />
          </div>
          <div>
            <label htmlFor="model-provider" className="block text-xs text-fg-muted mb-1">{t('settings.llm.provider')}</label>
            <Select id="model-provider" value={llmForm.provider} onChange={e => setLlmForm(p => ({
              ...p,
              provider: e.target.value as 'openai-compat' | 'anthropic',
            }))}>
              <option value="openai-compat">{t('settings.llm.providerOpenai')}</option>
              <option value="anthropic">{t('settings.llm.providerAnthropic')}</option>
            </Select>
          </div>
          <div>
            <label htmlFor="model-model" className="block text-xs text-fg-muted mb-1">{t('settings.llm.model')}</label>
            <Input id="model-model" value={llmForm.model} onChange={e => setLlmForm(p => ({ ...p, model: e.target.value }))} placeholder={t('settings.llm.modelHint')} />
          </div>
          <div>
            <label htmlFor="model-baseUrl" className="block text-xs text-fg-muted mb-1">{t('settings.llm.baseUrl')}</label>
            <Input id="model-baseUrl" value={llmForm.baseUrl} onChange={e => setLlmForm(p => ({ ...p, baseUrl: e.target.value }))} placeholder={llmForm.provider === 'anthropic' ? 'https://api.anthropic.com' : 'https://api.example.com/v1'} />
          </div>
          <div>
            <label htmlFor="model-apiKey" className="block text-xs text-fg-muted mb-1">{t('settings.llm.apiKey')}</label>
            <Input id="model-apiKey" autoComplete="off" aria-describedby="model-key-state"
              type="password"
              value={llmForm.apiKey}
              onChange={e => setLlmForm(p => ({ ...p, apiKey: e.target.value }))}
              placeholder={selectedProfile?.apiKeyMasked || t('settings.llm.keyPlaceholder')}
            />
          </div>
          <div id="model-key-state" className="self-center text-xs leading-relaxed text-fg-muted">
            {t(llmForm.apiKey.trim() ? 'settings.llm.keyEdited' : selectedProfile?.hasApiKey ? 'settings.llm.keySaved' : 'settings.llm.keyMissing')}
          </div>
        </div>

        <details className="settings-extra mt-4">
          <summary>{t('settings.llm.selfHosted.title')}</summary>
          <p className="text-[11px] text-fg-muted mb-3">{t('settings.llm.selfHosted.hint')}</p>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <label htmlFor="model-reasoningEffort" className="block text-xs text-fg-muted mb-1">{t('settings.llm.reasoningEffort')}</label>
              <Select id="model-reasoningEffort" value={llmForm.reasoningEffort} onChange={e => setLlmForm(p => ({ ...p, reasoningEffort: e.target.value }))}>
                {effortOptions(llmForm.reasoningEffort).map(value => (
                  <option key={value} value={value}>
                    {REASONING_EFFORT_LABEL_KEYS[value] ? t(REASONING_EFFORT_LABEL_KEYS[value]) : value}
                  </option>
                ))}
              </Select>
            </div>
            <div>
              <label htmlFor="model-reasoningBudget" className="block text-xs text-fg-muted mb-1">{t('settings.llm.reasoningBudget')}</label>
              <Input id="model-reasoningBudget"
                type="number"
                min={0}
                step={1}
                value={llmForm.reasoningBudget}
                disabled={llmForm.reasoningEffort === '' || llmForm.reasoningEffort === 'none'}
                onChange={e => setLlmForm(p => ({ ...p, reasoningBudget: e.target.value }))}
                placeholder="1024"
              />
            </div>
          </div>
          <div className="mt-4">
            <label htmlFor="model-caCert" className="block text-xs text-fg-muted mb-1">{t('settings.llm.caCert')}</label>
            <Textarea id="model-caCert"
              rows={5}
              className="font-mono"
              value={llmForm.caCert}
              onChange={e => setLlmForm(p => ({ ...p, caCert: e.target.value }))}
              placeholder="-----BEGIN CERTIFICATE-----"
              spellCheck={false}
            />
            <p className="text-[11px] text-fg-muted mt-1">{t('settings.llm.caCert.hint')}</p>
          </div>
        </details>

        <details className="settings-extra" data-testid="llm-pricing">
          <summary>{t('settings.llm.pricing')}</summary>
          <p className="text-[11px] text-fg-muted mb-3">{t('settings.llm.pricing.hint')}</p>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div>
              <label htmlFor="model-pricingInput" className="block text-xs text-fg-muted mb-1">{t('settings.llm.pricingInput')}</label>
              <Input id="model-pricingInput" type="number" min={0} step="any" value={llmForm.priceInput} onChange={e => setLlmForm(p => ({ ...p, priceInput: e.target.value }))} placeholder="0" />
            </div>
            <div>
              <label htmlFor="model-pricingCached" className="block text-xs text-fg-muted mb-1">{t('settings.llm.pricingCached')}</label>
              <Input id="model-pricingCached" type="number" min={0} step="any" value={llmForm.priceCached} onChange={e => setLlmForm(p => ({ ...p, priceCached: e.target.value }))} placeholder="0" />
            </div>
            <div>
              <label htmlFor="model-pricingOutput" className="block text-xs text-fg-muted mb-1">{t('settings.llm.pricingOutput')}</label>
              <Input id="model-pricingOutput" type="number" min={0} step="any" value={llmForm.priceOutput} onChange={e => setLlmForm(p => ({ ...p, priceOutput: e.target.value }))} placeholder="0" />
            </div>
          </div>
        </details>

        <div className="mt-4 flex items-center gap-4">
          <label className="text-sm text-fg-muted flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={llmForm.setActive}
              onChange={e => setLlmForm(p => ({ ...p, setActive: e.target.checked }))}
              className="accent-brand"
            />
            {t('settings.llm.setActiveOnSave')}
          </label>
        </div>

        <div className="mt-5 flex flex-wrap gap-2">
          <Button loading={saving} onClick={handleSaveLlm} icon={<Save className="w-4 h-4" />}>{t('settings.llm.save')}</Button>
          <Button variant="secondary" onClick={handleNewProfile}>{t('settings.llm.new')}</Button>
          <Button variant="ghost" disabled={!llmForm.profileId || selectedProfile?.isActive || saving} onClick={handleActivateLlm}>{t('settings.llm.activate')}</Button>
          <Button variant="ghost" className="text-status-danger ml-auto" disabled={!llmForm.profileId || saving} onClick={handleDeleteLlm}>{t('settings.llm.delete')}</Button>
        </div>
        </fieldset>
        {llmMessage && <p role="status" className="mt-3 text-sm text-fg-muted">{llmMessage}</p>}
      </Card>
      </section>
      <section hidden={current !== 'profile'}>

      <Card className="mb-6">
        <div className="flex items-center justify-between mb-4">
          <h2 className="font-heading font-semibold text-fg-primary flex items-center gap-2">
            <User className="w-5 h-5" /> {t('settings.profile.title')}
          </h2>
          {profile && <Tag variant="info">v{profile.version}</Tag>}
        </div>
        <p className="text-xs text-fg-muted mb-4 -mt-2">{t('settings.profile.desc')}</p>
        <div className="flex items-center justify-between mb-4">
        </div>

        <div className="space-y-4">
          <div>
            <label className="block text-xs text-fg-muted mb-1">{t('settings.profile.name')}</label>
            <Input
              value={profileForm.name || ''}
              onChange={e => setProfileForm(p => ({ ...p, name: e.target.value }))}
              placeholder={t('settings.profile.namePlaceholder')}
            />
          </div>
          <div>
            <label className="block text-xs text-fg-muted mb-1">{t('settings.profile.role')}</label>
            <Input
              value={profileForm.role || ''}
              onChange={e => setProfileForm(p => ({ ...p, role: e.target.value }))}
              placeholder={t('settings.profile.rolePlaceholder')}
            />
          </div>

          <KeywordInput
            label={t('settings.profile.interests')}
            values={profileForm.interests || []}
            onChange={v => setProfileForm(p => ({ ...p, interests: v }))}
          />
          <KeywordInput
            label={t('settings.profile.expertise')}
            values={profileForm.expertise || []}
            onChange={v => setProfileForm(p => ({ ...p, expertise: v }))}
          />
          <KeywordInput
            label={t('settings.profile.likes')}
            values={profileForm.preferences?.likeKeywords || []}
            onChange={v => setProfileForm(p => ({ ...p, preferences: { ...(p.preferences || {}), likeKeywords: v } }))}
          />
          <KeywordInput
            label={t('settings.profile.dislikes')}
            values={profileForm.preferences?.avoidKeywords || []}
            onChange={v => setProfileForm(p => ({ ...p, preferences: { ...(p.preferences || {}), avoidKeywords: v } }))}
          />
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs text-fg-muted mb-1">{t('settings.profile.outputFormat')}</label>
              <Input
                value={profileForm.workStyle?.outputFormat || ''}
                onChange={e => setProfileForm(p => ({ ...p, workStyle: { ...(p.workStyle || { outputFormat: '', language: '', detailLevel: '', tone: '' }), outputFormat: e.target.value } }))}
                placeholder={t('settings.profile.outputFormatPlaceholder')}
              />
            </div>
            <div>
              <label className="block text-xs text-fg-muted mb-1">{t('settings.profile.language')}</label>
              <Input
                value={profileForm.workStyle?.language || ''}
                onChange={e => setProfileForm(p => ({ ...p, workStyle: { ...(p.workStyle || { outputFormat: '', language: '', detailLevel: '', tone: '' }), language: e.target.value } }))}
                placeholder={t('settings.profile.languagePlaceholder')}
              />
            </div>
            <div>
              <label className="block text-xs text-fg-muted mb-1">{t('settings.profile.detailLevel')}</label>
              <Input
                value={profileForm.workStyle?.detailLevel || ''}
                onChange={e => setProfileForm(p => ({ ...p, workStyle: { ...(p.workStyle || { outputFormat: '', language: '', detailLevel: '', tone: '' }), detailLevel: e.target.value } }))}
                placeholder={t('settings.profile.detailLevelPlaceholder')}
              />
            </div>
            <div>
              <label className="block text-xs text-fg-muted mb-1">{t('settings.profile.tone')}</label>
              <Input
                value={profileForm.workStyle?.tone || ''}
                onChange={e => setProfileForm(p => ({ ...p, workStyle: { ...(p.workStyle || { outputFormat: '', language: '', detailLevel: '', tone: '' }), tone: e.target.value } }))}
                placeholder={t('settings.profile.tonePlaceholder')}
              />
            </div>
          </div>
          <div>
            <label className="block text-xs text-fg-muted mb-1">{t('settings.profile.background')}</label>
            <Textarea
              rows={3}
              value={profileForm.background || ''}
              onChange={e => setProfileForm(p => ({ ...p, background: e.target.value }))}
            />
          </div>

          <div className="flex flex-wrap gap-2 pt-2">
            <Button loading={saving} onClick={handleSaveProfile} icon={<Save className="w-4 h-4" />}>{t('settings.profile.save', { version: (profile?.version || 0) + 1 })}</Button>
            <Button variant="secondary" onClick={handleResetProfile} icon={<RefreshCw className="w-4 h-4" />}>{t('settings.profile.reset')}</Button>
          </div>
          {profileMessage && <p className="text-sm text-fg-muted">{profileMessage}</p>}
        </div>
      </Card>

      </section>
      <section hidden={current !== 'workspaces'}>
      <Card className="mb-6">
        <h2 className="font-heading font-semibold text-fg-primary mb-1 flex items-center gap-2">
          <FolderOpen className="w-5 h-5" /> {t('settings.ws.title')}
        </h2>
        <p className="text-xs text-fg-muted mb-4">
          {t('settings.ws.desc')}
        </p>

        <div className="file-permission">
          <label>
            <span>{t('settings.ws.allowFiles')}</span>
            <input type="checkbox" role="switch" aria-label={t('settings.ws.allowFiles')} checked={fileApproval === true}
              disabled={fileBusy || fileApproval === undefined} onChange={e => changeFileApproval(e.target.checked)} />
          </label>
          <p>{t('settings.ws.allowFilesScope')} {t('settings.ws.allowFilesOff')}</p>
          {fileError && <p role="alert">{fileError} <button onClick={loadWorkspaces}>{t('tasks.retry')}</button></p>}
        </div>
        {workspaces.length > 0 && (
          <div className="space-y-1.5 mb-4">
            {workspaces.map(w => (
              <div key={w.id} className="permission-row">
                <FolderOpen size={18} />
                <div className="min-w-0 flex-1">
                  <p className="font-medium text-fg-primary truncate" title={w.name}>{w.name}</p>
                  <code className="block text-fg-muted truncate" title={w.dir}>{w.dir}</code>
                </div>
                <Select data-permission={w.id} aria-label={w.name + ' · ' + t('chat.permissionTitle')}
                  value={w.permission} disabled={fileBusy}
                  onChange={e => changeFileApproval({ id: w.id, permission: e.target.value })}>
                  <option value="ask">{t(fileApproval ? 'chat.autoGlobal' : 'chat.permAsk')}</option>
                  <option value="readonly">{t('chat.permReadonly')}</option>
                  <option value="auto">{t('chat.permAuto')}</option>
                </Select>
                {activeWsId === w.id ? <Tag variant="success">{t('settings.ws.current')}</Tag>
                  : <Button size="sm" variant="ghost" onClick={() => handleActivateWorkspace(w.id)}>{t('settings.ws.setCurrent')}</Button>}
                <button className="chat-icon" disabled={fileBusy} aria-label={t('settings.ws.unbind', { name: w.name })} onClick={() => handleDeleteWorkspace(w.id)}><X className="w-3.5 h-3.5" /></button>
              </div>
            ))}
          </div>
        )}

        <div className="grid grid-cols-1 md:grid-cols-[1fr_2fr_auto] gap-3 items-end">
          <div className="min-w-0">
            <label className="block text-xs text-fg-muted mb-1">{t('settings.ws.name')}</label>
            <Input value={wsForm.name} onChange={e => setWsForm(f => ({ ...f, name: e.target.value }))} placeholder={t('settings.ws.namePlaceholder')} />
          </div>
          <div className="min-w-0">
            <label className="block text-xs text-fg-muted mb-1">{t('settings.ws.dir')}</label>
            <Input value={wsForm.dir} onChange={e => setWsForm(f => ({ ...f, dir: e.target.value }))} placeholder={t('chat.workspacePath')} />
          </div>
          <div>
            <label className="block text-xs text-fg-muted mb-1">{t('settings.ws.permission')}</label>
            <Select aria-label={t('settings.ws.permission')} value={wsForm.permission} onChange={e => setWsForm(f => ({ ...f, permission: e.target.value }))}>
              <option value="ask">{t(fileApproval ? 'chat.autoGlobal' : 'settings.ws.permAsk')}</option>
              <option value="readonly">{t('settings.ws.permReadonly')}</option>
              <option value="auto">{t('settings.ws.permAuto')}</option>
            </Select>
          </div>
        </div>
        <div className="mt-3 flex items-center gap-3">
          <Button onClick={handleCreateWorkspace} disabled={!wsForm.name.trim() || !wsForm.dir.trim()} icon={<Plus className="w-4 h-4" />}>{t('settings.ws.create')}</Button>
          {wsMessage && <p className="text-xs text-fg-muted">{wsMessage}</p>}
        </div>
      </Card>

      </section>
      <section hidden={current !== 'memory'}>
      <Card className="mb-6">
        <h2 className="font-heading font-semibold text-fg-primary mb-1 flex items-center gap-2">
          <Brain className="w-5 h-5" /> {t('settings.memory.title')}
          {/* 离线对账（Dreaming）：记忆库 ↔ 历史轨迹核对，矛盾只提议改写（人审闸门） */}
          <Button
            size="sm"
            variant="ghost"
            className="ml-auto"
            disabled={auditBusy}
            onClick={runMemoryAudit}
            icon={<MoonStar className="w-3.5 h-3.5" />}
          >
            {auditBusy ? t('settings.memory.auditRunning') : t('settings.memory.audit')}
          </Button>
        </h2>
        <p className="text-xs text-fg-muted mb-4">
          {t('settings.memory.desc')}
        </p>
        {auditMsg && <p className="text-xs text-status-success mb-3">{auditMsg}</p>}
        {/* 记忆实体索引（B5）：同实体零散记录串联检索；阈值自动启用（成本-收益对齐） */}
        <div className="flex items-center gap-3 flex-wrap mb-4 pb-3 border-b border-glass-border">
          <span className="text-xs text-fg-muted">{t('settings.memory.entityTitle')}</span>
          <label className="flex items-center gap-1.5 text-xs cursor-pointer">
            <input
              type="checkbox"
              className="accent-brand cursor-pointer"
              checked={entityState.enabled}
              onChange={async e => {
                const v = e.target.checked;
                setEntityState(s => ({ ...s, enabled: v, saving: true }));
                try { await api.saveRunBudget({ entityIndexEnabled: v }); } catch (err: any) { alert(err.message); }
                finally { setEntityState(s => ({ ...s, saving: false })); }
              }}
            />
            {t('settings.memory.entityToggle')}
          </label>
          <label className="flex items-center gap-1 text-xs">
            {t('settings.memory.entityThreshold')}
            <input
              type="number"
              className="w-16 text-xs bg-bg-elev/50 border border-glass-border rounded px-1.5 py-0.5"
              defaultValue={entityState.threshold}
              onBlur={async e => {
                const v = Number(e.target.value) || 8;
                try { await api.saveRunBudget({ entityIndexThreshold: v }); setEntityState(s => ({ ...s, threshold: v })); } catch (err: any) { alert(err.message); }
              }}
            />
          </label>
          <Button size="sm" variant="ghost" disabled={entityBackfilling} onClick={runEntityBackfill} icon={<Database className="w-3.5 h-3.5" />}>
            {entityBackfilling ? t('settings.memory.entityBackfilling') : t('settings.memory.entityBackfill')}
          </Button>
          <span className="text-[11px] text-fg-muted">
            {entityState.active
              ? t('settings.memory.entityActive', { n: entityState.entityCount })
              : t('settings.memory.entityInactive', { t: entityState.threshold })}
          </span>
        </div>
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <div className="space-y-1.5 md:col-span-1">
            {memoryFiles.length === 0 && <p className="text-xs text-fg-muted">{t('settings.memory.empty')}</p>}
            {memoryFiles.map(f => {
              const u = memoryUsage[f.name];
              // 信任徽标如实显示：带"未审"标记的显示未审、带"已审"标记的显示已审；
              // 没有标记的旧文件不显示"已审"（它只是默认可信，并没有人审过）
              const certified = f.trustMarked === true && f.trust === 'reviewed';
              const trustBadge = f.trustMarked
                ? (f.trust === 'unreviewed'
                    ? <span className="text-[10px] px-1.5 py-px rounded bg-amber-500/10 text-amber-400">{t('settings.memory.unreviewed')}</span>
                    : <span className="text-[10px] px-1.5 py-px rounded bg-status-success/10 text-status-success">{t('settings.memory.reviewed')}</span>)
                : null;
              const sourceBadge = f.source === 'external'
                ? <span className="text-[10px] px-1.5 py-px rounded bg-brand-soft text-brand">{t('settings.memory.externalSource')}</span>
                : null;
              return (
              <div key={f.name} className={`p-2 rounded-lg cursor-pointer text-xs ${memoryName === f.name ? 'bg-brand-soft text-brand' : 'hover:bg-bg-elev/40 text-fg-secondary'}`} onClick={() => openMemoryFile(f.name)}>
                <div className="flex items-center gap-1">
                  <input
                    type="checkbox"
                    className="accent-brand cursor-pointer shrink-0"
                    checked={mergeSel.has(f.name)}
                    onClick={e => e.stopPropagation()}
                    onChange={e => {
                      setMergeSel(prev => {
                        const next = new Set(prev);
                        if (e.target.checked) next.add(f.name); else next.delete(f.name);
                        return next;
                      });
                      // 不再每次勾选都清空 target（用户可能已输入自定义名）
                    }}
                  />
                  <FileText className="w-3.5 h-3.5 shrink-0" />
                  <span className="truncate flex-1">{f.name}</span>
                  <button className="text-fg-disabled hover:text-status-danger" onClick={e => { e.stopPropagation(); deleteMemoryFile(f.name); }}>×</button>
                </div>
                {/* 第二行：信任与来源徽标、"标为已审"入口、使用统计徽标（命中 N 次 / 疑似误导 / 久未使用 — 只标记，处置权在人）。
                    "标为已审"放在这一行而不是文件名那一行：这一栏本来就窄，不能再挤占文件名 */}
                {(u?.useCount > 0 || u?.flagged || u?.stale || trustBadge || sourceBadge || !certified) && (
                  <div className="flex items-center gap-1 mt-1 ml-5 flex-wrap">
                    {trustBadge}
                    {sourceBadge}
                    {/* 这一行会因为有徽标 / 按钮而渲染（此时可能没有使用记录），所以读取都带 ?. */}
                    {u?.useCount > 0 && <span className="text-[10px] px-1.5 py-px rounded bg-bg-elev/60 text-fg-muted">{t('settings.memory.usedTimes', { n: u.useCount })}</span>}
                    {u?.flagged && <span className="text-[10px] px-1.5 py-px rounded bg-red-500/10 text-red-400">{t('settings.memory.flagged')}</span>}
                    {u?.stale && <span className="text-[10px] px-1.5 py-px rounded bg-amber-500/10 text-amber-400">{t('settings.memory.stale', { d: u.idleDays ?? 0 })}</span>}
                    {/* 还没有被用户确认过的文件，给一条正式的盖章入口（已审的不再显示） */}
                    {!certified && (
                      <button
                        className="text-[10px] px-1.5 py-px rounded bg-brand-soft text-brand"
                        title={t('settings.memory.reviewButtonTitle')}
                        onClick={e => { e.stopPropagation(); reviewMemoryFile(f.name); }}
                      >
                        {t('settings.memory.reviewButton')}
                      </button>
                    )}
                  </div>
                )}
              </div>
              );
            })}
            {/* 多选合并：LLM 全保留整理（一条不丢，按主题重组），原文件备份进 .history/ 后移除；
                撤销最近一次合并（手动合并与自动整理都算）——合并后文件数可能降到 1，所以这一区不以"≥2 个文件"为显示条件 */}
            {memoryFiles.length >= 1 && (
              <div className="pt-2 mt-1 border-t border-glass-border space-y-1.5">
                {/* 这一行栏宽有限：输入框有最小宽度，按钮不参与压缩、文字不折行，放不下就整体换行
                    （此前两个按钮被挤成一个字一行） */}
                <div className="flex flex-wrap gap-1.5 items-center">
                  {memoryFiles.length >= 2 && (
                    <input
                      value={mergeTarget}
                      onChange={e => setMergeTarget(e.target.value)}
                      placeholder={t('settings.memory.mergeTargetPlaceholder', { n: mergeSel.size })}
                      className="flex-1 min-w-[150px] bg-bg-panel/50 border border-glass-border rounded-lg px-2 py-1 text-[11px] font-mono text-fg-primary"
                    />
                  )}
                  {memoryFiles.length >= 2 && (
                    <Button
                      size="sm"
                      variant="secondary"
                      className="shrink-0 whitespace-nowrap"
                      disabled={mergeSel.size < 2 || merging || undoing}
                      loading={merging}
                      onClick={doMergeMemory}
                    >
                      {t('settings.memory.mergeButton')}
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="secondary"
                    className="shrink-0 whitespace-nowrap"
                    disabled={merging}
                    loading={undoing}
                    onClick={doUndoMerge}
                  >
                    {t('settings.memory.undoButton')}
                  </Button>
                </div>
                {mergeMsg && <p className={`text-[11px] ${mergeMsg.startsWith('✗') ? 'text-status-danger' : 'text-status-success'}`}>{mergeMsg}</p>}
              </div>
            )}
          </div>
          <div className="md:col-span-2 space-y-2">
            <div className="flex gap-2 items-center">
              <input value={memoryName} onChange={e => setMemoryName(e.target.value)} placeholder={t('settings.memory.filePlaceholder')}
                className="flex-1 bg-bg-panel/50 border border-glass-border rounded-lg px-3 py-1.5 text-xs font-mono text-fg-primary" />
              <Button size="sm" onClick={saveMemoryFile} icon={<Save className="w-3.5 h-3.5" />}>{t('settings.memory.save')}</Button>
            </div>
            <textarea value={memoryContent} onChange={e => setMemoryContent(e.target.value)} rows={10}
              placeholder={t('settings.memory.contentPlaceholder')}
              className="w-full bg-bg-panel/50 border border-glass-border rounded-lg p-3 text-xs font-mono text-fg-primary font-mono" />
          </div>
        </div>
      </Card>

      </section>
      <section hidden={current !== 'platform'}>
      <Card>
        <h2 className="font-heading font-semibold text-fg-primary mb-4">{t('settings.platform.title')}</h2>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <ConfigItem label={t('settings.platform.port')} value={config?.port} />
          <ConfigItem label={t('settings.platform.skillsDir')} value={config?.skillsDir} />
          <ConfigItem label={t('settings.platform.sandbox')} value={config?.sandboxMode} />
          <ConfigItem label={t('settings.platform.maxTasks')} value={config?.maxConcurrentTasks} />
          <ConfigItem label={t('settings.platform.maxAgents')} value={config?.maxConcurrentAgentsPerTask} />
          <ConfigItem label={t('settings.platform.version')} value={`CORAL v${version}`} />
          {identity && <ConfigItem label={t('settings.platform.build')} value={buildText(identity, t)} />}
          {identity && <ConfigItem label={t('settings.platform.process')} value={processText(identity, t)} />}
        </div>
      </Card>
      </section>
        </div>
      </div>
    </div>
  );
}

function ThemeSettingsCard() {
  const { mode, effective, setMode } = useTheme();
  const { t } = useI18n();

  const options: Array<{ value: ThemeMode; label: string; desc: string; icon: any }> = [
    { value: 'light', label: t('settings.theme.light'), desc: t('settings.theme.lightDesc'), icon: Sun },
    { value: 'dark', label: t('settings.theme.dark'), desc: t('settings.theme.darkDesc'), icon: Moon },
    { value: 'system', label: t('settings.theme.system'), desc: t('settings.theme.systemDesc'), icon: Monitor },
  ];

  return (
    <Card className="mb-6">
      <div className="flex items-center justify-between mb-4">
        <h2 className="font-heading font-semibold text-fg-primary flex items-center gap-2">
          <Palette className="w-5 h-5" /> {t('settings.theme.title')}
        </h2>
        <Tag variant={effective === 'dark' ? 'info' : 'success'}>
          {t('settings.theme.current', { mode: effective === 'dark' ? t('settings.theme.dark') : t('settings.theme.light') })}
        </Tag>
      </div>
      <p className="text-sm text-fg-muted mb-4">
        {t('settings.theme.desc')}
      </p>
      <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
        {options.map(opt => {
          const Icon = opt.icon;
          const active = mode === opt.value;
          return (
            <button
              key={opt.value}
              type="button"
              onClick={() => setMode(opt.value)}
              className={`text-left p-4 rounded-xl border transition-all cursor-pointer ${
                active
                  ? 'border-brand bg-brand-soft shadow-glass'
                  : 'border-glass-border bg-bg-panel/40 hover:bg-bg-elev/40 hover:border-glass-borderStrong'
              }`}
            >
              <div className="flex items-center gap-2 mb-1">
                <Icon className={`w-4 h-4 ${active ? 'text-brand' : 'text-fg-secondary'}`} />
                <span className={`font-semibold text-sm ${active ? 'text-brand' : 'text-fg-primary'}`}>
                  {opt.label}
                </span>
                {active && <Tag variant="brand">{t('settings.theme.chosen')}</Tag>}
              </div>
              <p className="text-xs text-fg-muted">{opt.desc}</p>
            </button>
          );
        })}
      </div>
    </Card>
  );
}

function ConfigItem({ label, value }: { label: string; value: any }) {
  return (
    <div>
      <label className="block text-xs text-fg-muted mb-1">{label}</label>
      <p className="text-sm text-fg-primary font-mono bg-bg-panel/50 px-3 py-2 rounded-lg border border-glass-border">
        {value ?? '-'}
      </p>
    </div>
  );
}

function KeywordInput({ label, values, onChange }: { label: string; values: string[]; onChange: (v: string[]) => void }) {
  const { t } = useI18n();
  const [draft, setDraft] = useState('');
  const add = () => {
    const items = draft.split(/[,;\s\n]+/).map(s => s.trim()).filter(Boolean);
    if (!items.length) return;
    onChange([...new Set([...values, ...items])]);
    setDraft('');
  };
  return (
    <div>
      <label className="block text-xs text-fg-muted mb-1 flex items-center gap-1"><TagIcon className="w-3 h-3" /> {label}</label>
      <div className="flex flex-wrap gap-1.5 mb-2">
        {values.map((v, i) => (
          <span key={`${v}-${i}`} className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs bg-bg-elev/60 text-fg-secondary border border-glass-border">
            {v}
            <button
              className="text-fg-muted hover:text-status-danger cursor-pointer"
              onClick={() => onChange(values.filter((_, j) => j !== i))}
            >
              <X className="w-3 h-3" />
            </button>
          </span>
        ))}
      </div>
      <div className="flex gap-2">
        <Input
          value={draft}
          onChange={e => setDraft(e.target.value)}
          placeholder={t('settings.keyword.placeholder')}
          onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); add(); } }}
        />
        <Button variant="secondary" onClick={add} icon={<Plus className="w-3 h-3" />}>{t('settings.keyword.add')}</Button>
      </div>
    </div>
  );
}

interface HttpFetchPolicyState { allowPrivate: boolean; allowedHosts: string[] }

/**
 * 联网访问（2026-12-17）：模型的联网工具默认不访问本机 / 内网 / 云元数据地址——
 * 防止网页里的内容指使模型去读本机或内网的服务。用户可以 ① 整类放开 ② 按主机加白名单。
 * 自成一块、自己取数自己存，不碰页面其它部分的状态。
 */
function OutboundPolicyCard() {
  const { t } = useI18n();
  const [policy, setPolicy] = useState<HttpFetchPolicyState | null>(null);
  const [draftHosts, setDraftHosts] = useState('');
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    api.getHttpFetchPolicy()
      .then(p => { setPolicy(p); setDraftHosts(p.allowedHosts.join('\n')); })
      .catch((err: any) => setError(err?.message ?? String(err)));
  }, []);

  const save = async (patch: { allowPrivate?: boolean; allowedHosts?: string[] }) => {
    setSaving(true); setSaved(false); setError('');
    try {
      const next = await api.saveHttpFetchPolicy(patch);
      setPolicy(next);
      setDraftHosts(next.allowedHosts.join('\n'));
      setSaved(true);
      setTimeout(() => setSaved(false), 2500);
    } catch (err: any) {
      setError(err?.message ?? t('settings.common.saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card className="mb-6">
      <h2 className="font-heading font-semibold text-fg-primary mb-4 flex items-center gap-2">
        <Shield className="w-5 h-5" /> {t('settings.outbound.title')}
      </h2>
      <label className="flex items-start gap-1.5 text-xs cursor-pointer">
        <input
          type="checkbox"
          className="accent-brand cursor-pointer mt-0.5 shrink-0"
          checked={policy?.allowPrivate === true}
          disabled={!policy || saving}
          onChange={e => { void save({ allowPrivate: e.target.checked }); }}
        />
        <span>{t('settings.outbound.allowLabel')}</span>
      </label>
      <p className="text-[11px] text-fg-muted mt-1">{t('settings.outbound.allowHint')}</p>
      <div className="mt-3">
        <label className="text-xs text-fg-muted mb-1 block">{t('settings.outbound.hostsLabel')}</label>
        <Textarea
          rows={3}
          value={draftHosts}
          disabled={saving}
          onChange={e => setDraftHosts(e.target.value)}
          placeholder={t('settings.outbound.hostsPlaceholder')}
        />
        <p className="text-[11px] text-fg-muted mt-1">{t('settings.outbound.hostsHint')}</p>
      </div>
      <div className="flex items-center gap-3 mt-3">
        <Button
          disabled={saving || !policy}
          onClick={() => { void save({ allowedHosts: draftHosts.split(/\r?\n/).map(s => s.trim()).filter(Boolean) }); }}
        >
          {saving ? t('settings.outbound.saving') : t('settings.outbound.save')}
        </Button>
        {saved && <span className="text-xs text-status-success">{t('settings.outbound.saved')}</span>}
        {error && <span className="text-xs text-status-danger">{error}</span>}
      </div>
      <p className="text-xs text-fg-muted mt-2">{t('settings.outbound.desc')}</p>
    </Card>
  );
}
