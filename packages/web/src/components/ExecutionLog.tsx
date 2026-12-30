import { useEffect, useRef, useState } from 'react';
import {
  CheckCircle2, XCircle, Loader2, ChevronDown, ChevronRight,
  ListTodo, FileText, Globe, Search, Brain, Users, FileEdit,
  FilePlus, Wrench, Circle, Zap, HelpCircle,
} from 'lucide-react';
import { useI18n } from '../i18n';
import { Fold } from './ui';

/**
 * 执行过程 UI v2 — 逐步操作日志（截图风格）。
 * 替代旧 ToolCardsView：不再是展开式工具卡片，而是垂直时间线上的一行行操作，
 * 每行 = 人话描述 + 状态图标 + 可展开的详细输入/输出。
 */

export interface ToolCardItem {
  callId: string;
  tool: string;
  agentId: string;
  /** unknown = 发出去却没有下文（取消 / 打断 / 进程中断）：既不是失败也不是完成 */
  status: 'running' | 'ok' | 'failed' | 'unknown';
  /** 结果未知时能不能直接重做：safe / verify_first / unknown */
  redo?: string;
  inputPreview?: string;
  resultPreview?: string;
  error?: string;
  /** 结果太长时全文存进了证据库：按编号可以取回来看 */
  evidence?: { id: string; chars: number };
}

export interface TodoItem {
  content: string;
  status: string;
}

/** i18n 翻译函数类型（供模块级辅助函数使用） */
type TFn = (key: string, params?: Record<string, string | number>) => string;

/** 把工具调用翻译成一行人话 + 图标 */
function describeAction(card: ToolCardItem, t: TFn): { icon: typeof FileText; text: string } {
  const input = card.inputPreview ?? '';
  const tryMatch = (re: RegExp): string | null => {
    const m = input.match(re);
    return m ? m[1] : null;
  };

  const path = tryMatch(/"path"\s*:\s*"([^"]{1,60})"/);
  const url = tryMatch(/"url"\s*:\s*"([^"]{1,60})"/);
  const query = tryMatch(/"query"\s*:\s*"([^"]{1,40})"/);
  const goal = tryMatch(/"goal"\s*:\s*"([^"]{1,40})"/);

  switch (card.tool) {
    case 'fs_list':
      return { icon: FileText, text: path ? t('execlog.listFilesPath', { path }) : t('execlog.listFiles') };
    case 'fs_read':
      return { icon: FileText, text: t('execlog.readFile', { path: path ?? '' }) };
    case 'fs_write':
      return { icon: FilePlus, text: t('execlog.writeFile', { path: path ?? '' }) };
    case 'fs_edit':
      return { icon: FileEdit, text: t('execlog.editFile', { path: path ?? '' }) };
    case 'fs_search':
      return { icon: Search, text: path ? t('execlog.searchQueryPath', { query: query ?? '', path }) : t('execlog.searchQuery', { query: query ?? '' }) };
    case 'docx_read':
      return { icon: FileText, text: t('execlog.readWord', { path: path ?? '' }) };
    case 'docx_write':
      return { icon: FilePlus, text: t('execlog.writeWord', { path: path ?? '' }) };
    case 'http_fetch':
      return { icon: Globe, text: t('execlog.fetchUrl', { url: url ?? '' }) };
    case 'todo_write':
      return { icon: ListTodo, text: t('execlog.updateTodo') };
    case 'memory_search':
      return { icon: Brain, text: t('execlog.searchMemory', { query: query ?? '' }) };
    case 'memory_write':
      return { icon: Brain, text: t('execlog.writeMemory') };
    case 'memory_read':
    case 'memory_list':
      return { icon: Brain, text: t('execlog.readMemory') };
    case 'agent_spawn':
      return { icon: Users, text: t('execlog.spawnAgent', { goal: goal ?? t('execlog.execSubtask') }) };
    case 'past_runs':
      return { icon: Search, text: t('execlog.findRuns') };
    case 'shell_run':
      return { icon: Zap, text: t('execlog.runCommand') };
    case 'evidence_read':
      return { icon: FileText, text: t('execlog.readEvidence') };
    case 'dual_review':
      return { icon: Users, text: t('execlog.dualReview') };
    case 'memory_review':
      return { icon: Brain, text: t('execlog.confirmMemory') };
    default:
      if (card.tool.startsWith('skill_')) {
        return { icon: Wrench, text: t('execlog.runSkill', { name: card.tool.replace('skill_', '') }) };
      }
      return { icon: Wrench, text: card.tool };
  }
}

/** 单条操作行 */
function ActionRow({ card, onOpenEvidence }: { card: ToolCardItem; onOpenEvidence?: (e: { callId: string; evidenceId: string; chars: number }) => void }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const { icon: Icon, text } = describeAction(card, t);
  const isSub = card.agentId !== 'main';

  return (
    <div className={`group relative ${isSub ? 'ml-4' : ''}`}>
      {/* 时间线连接线 */}
      <div className="absolute left-[9px] top-[22px] bottom-[-6px] w-px bg-glass-border group-last:hidden" />

      <button
        className="w-full flex items-start gap-2 py-[3px] cursor-pointer text-left"
        onClick={() => setOpen(o => !o)}
        aria-expanded={open}
      >
        {/* 状态图标 */}
        <span className="shrink-0 mt-[1px] w-[18px] h-[18px] flex items-center justify-center">
          {card.status === 'running' ? <Loader2 className="w-3.5 h-3.5 text-status-info animate-spin" />
           : card.status === 'ok' ? <CheckCircle2 className="w-3.5 h-3.5 text-status-success" />
           : card.status === 'unknown' ? <HelpCircle className="w-3.5 h-3.5 text-status-warn" />
           : <XCircle className="w-3.5 h-3.5 text-status-danger" />}
        </span>

        {/* 图标 + 描述 */}
        <span className="flex items-center gap-1.5 min-w-0 flex-1">
          <Icon className={`w-3 h-3 shrink-0 ${card.status === 'ok' ? 'text-fg-muted' : 'text-fg-secondary'}`} />
          <span className={`text-xs truncate ${card.status === 'running' ? 'text-fg-primary font-medium' : card.status === 'failed' ? 'text-status-danger' : card.status === 'unknown' ? 'text-status-warn' : 'text-fg-secondary'}`}>
            {text}
          </span>
          {card.status === 'unknown' && (
            <span className="shrink-0 text-[10px] text-status-warn" title={t('execlog.toolUnknownTip')}>
              {t('execlog.toolUnknown')} · {t(card.redo === 'safe' ? 'execlog.toolUnknownSafe' : 'execlog.toolUnknownVerify')}
            </span>
          )}
          {isSub && <span className="text-[9px] text-brand/60 shrink-0 font-mono">{card.agentId.slice(0, 8)}</span>}
        </span>

        {/* 展开箭头 */}
        {(card.inputPreview || card.resultPreview || card.error || (card.evidence && onOpenEvidence)) && (
          <span className="shrink-0 mt-[2px]">
            {open ? <ChevronDown className="w-3 h-3 text-fg-muted" /> : <ChevronRight className="w-3 h-3 text-fg-disabled group-hover:text-fg-muted" />}
          </span>
        )}
      </button>

      {/* 展开的详情 */}
      <Fold open={open}>
        <div className="ml-[26px] mb-1 space-y-1">
          {card.inputPreview && (
            <div>
              <p className="text-[9px] text-fg-muted mb-0.5 uppercase tracking-wide">Input</p>
              <pre className="bg-bg-elev/60 border border-glass-border/50 rounded px-2 py-1 text-[10px] font-mono text-fg-secondary overflow-auto max-h-28 whitespace-pre-wrap break-all">{card.inputPreview}</pre>
            </div>
          )}
          {card.resultPreview && (
            <div>
              <p className="text-[9px] text-fg-muted mb-0.5 uppercase tracking-wide">Result</p>
              <pre className="bg-bg-elev/60 border border-glass-border/50 rounded px-2 py-1 text-[10px] font-mono text-fg-secondary overflow-auto max-h-36 whitespace-pre-wrap break-all">{card.resultPreview}</pre>
            </div>
          )}
          {card.evidence && onOpenEvidence && (
            <button
              type="button"
              data-testid={`evidence-open-${card.callId}`}
              onClick={() => onOpenEvidence({ callId: card.callId, evidenceId: card.evidence!.id, chars: card.evidence!.chars })}
              className="text-[10px] text-brand hover:text-brand-hover hover:underline cursor-pointer"
            >
              {t('execlog.viewEvidence', { n: card.evidence.chars })}
            </button>
          )}
          {card.error && <p className="text-[10px] text-status-danger bg-status-danger/5 border border-status-danger/20 rounded px-2 py-1">{card.error}</p>}
        </div>
      </Fold>
    </div>
  );
}

/** 主组件：任务清单 + 操作时间线 */
export function ExecutionLogView({ todos, toolCards, running, onOpenEvidence }: {
  todos: TodoItem[];
  toolCards: ToolCardItem[];
  running?: boolean;
  /** 点"查看全文"：把证据编号交给页面去取全文（不给就不显示这个入口） */
  onOpenEvidence?: (e: { callId: string; evidenceId: string; chars: number }) => void;
}) {
  const { t } = useI18n();
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const lastCardId = toolCards.at(-1)?.callId;

  // 直播时自动滚动到最新操作
  useEffect(() => {
    if (running && scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [lastCardId, running]);

  const completed = todos.filter(t => t.status === 'completed').length;

  return (
    <div className="space-y-2">
      {/* 任务清单（有 todo 时显示） */}
      {todos.length > 0 && (
        <div className="pb-1">
          <div className="flex items-center gap-1.5 mb-1">
            <ListTodo className="w-3 h-3 text-fg-muted" />
            <span className="text-[10px] text-fg-muted font-medium">{t('execlog.todoTitle')}</span>
            <span className={`text-[9px] px-1 py-px rounded ${completed === todos.length ? 'bg-status-success/10 text-status-success' : 'bg-status-info/10 text-status-info'}`}>
              {completed}/{todos.length}
            </span>
          </div>
          <div className="space-y-[2px] pl-1">
            {todos.map((t, i) => (
              <div key={i} className="flex items-center gap-1.5 text-[11px] leading-4">
                {t.status === 'completed' ? <CheckCircle2 className="w-3 h-3 text-status-success shrink-0" />
                 : t.status === 'in_progress' ? <Loader2 className="w-3 h-3 text-status-info animate-spin shrink-0" />
                 : <Circle className="w-3 h-3 text-fg-disabled shrink-0" />}
                <span className={t.status === 'completed' ? 'text-fg-muted line-through' : 'text-fg-secondary'}>{t.content}</span>
              </div>
            ))}
          </div>
        </div>
      )}
      {todos.length === 0 && running && (
        <p className="text-[11px] text-fg-muted">{t('execlog.planning')}</p>
      )}

      {/* 操作时间线 */}
      {toolCards.length > 0 && (
        <div className="pt-1">
          <div className="flex items-center gap-1.5 mb-1">
            <Zap className="w-3 h-3 text-fg-muted" />
            <span className="text-[10px] text-fg-muted font-medium">{t('execlog.stepsTitle')}</span>
            <span className="text-[9px] text-fg-disabled">{t('execlog.stepCount', { n: toolCards.length })}</span>
          </div>
          <div ref={scrollRef} className="space-y-0 max-h-none">
            {toolCards.map(card => (
              <ActionRow key={card.callId} card={card} onOpenEvidence={onOpenEvidence} />
            ))}
          </div>
        </div>
      )}
      {toolCards.length === 0 && running && (
        <p className="text-[11px] text-fg-muted">{t('execlog.waitingAgent')}</p>
      )}
    </div>
  );
}
