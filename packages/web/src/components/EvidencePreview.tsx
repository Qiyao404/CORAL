import { useEffect, useState } from 'react';
import { FileText } from 'lucide-react';
import { api } from '../api/client';
import { Button, Modal } from './ui';
import { useI18n } from '../i18n';

/**
 * 证据库全文（2026-12-25）：工具结果太长时，全文存在证据库里、模型只拿到摘要
 * （真实库里 51% 的任务遇到过）。以前界面上拿到的也只有裁后的文本。这里按编号把全文取回来看。
 * 一页 6 万字，最多取前 20 万字——再大的页面在弹窗里也翻不动，超出如实说明。
 */

export const EVIDENCE_PAGE_CHARS = 60_000;
export const EVIDENCE_PREVIEW_CAP = 200_000;

export interface EvidencePage {
  record: { id: string; tool: string; chars: number };
  page: string;
  offset: number;
  limit: number;
  hasMore: boolean;
}

/** 分页取全文，直到取完或到上限。返回取到的文字、总共取了多少字、记录自报的总字数 */
export async function loadEvidenceText(
  fetchPage: (offset: number, limit: number) => Promise<EvidencePage>,
): Promise<{ tool: string; content: string; chars: number }> {
  let content = '';
  let tool = '';
  let hasMore = true;
  let chars = 0;
  while (hasMore && content.length < EVIDENCE_PREVIEW_CAP) {
    const page = await fetchPage(content.length, EVIDENCE_PAGE_CHARS);
    tool = page.record?.tool ?? tool;
    chars = Number(page.record?.chars) || 0;
    const text = page.page ?? '';
    content += text;
    hasMore = page.hasMore === true && text.length > 0;
  }
  return { tool, content, chars };
}

export function EvidencePreview({ runId, evidence, onClose }: {
  runId: string;
  evidence: { id: string; chars: number };
  onClose: () => void;
}) {
  const { t } = useI18n();
  const [state, setState] = useState<{ loading: true } | { tool: string; content: string; chars: number } | { error: string }>({ loading: true });

  useEffect(() => {
    let stale = false;
    setState({ loading: true });
    loadEvidenceText((offset, limit) => api.getRunEvidence(runId, evidence.id, offset, limit))
      .then(r => { if (!stale) setState(r); })
      .catch((err: any) => { if (!stale) setState({ error: err?.message ?? String(err) }); });
    return () => { stale = true; };
  }, [runId, evidence.id]);

  const title = 'loading' in state || 'error' in state ? evidence.id : `${state.tool || 'evidence'} · ${evidence.id}`;
  return (
    <Modal open onClose={onClose} width="max-w-3xl" title={title} footer={<Button variant="ghost" onClick={onClose}>{t('chat.close')}</Button>}>
      <div data-testid="evidence-preview" className="max-h-[min(70dvh,640px)] overflow-y-auto pr-1">
        {'loading' in state && <p className="text-xs text-fg-muted">{t('chat.loadingPreview')}</p>}
        {'error' in state && <p className="text-xs text-status-danger">{t('chat.evidenceLoadFailed', { error: state.error })}</p>}
        {!('loading' in state) && !('error' in state) && (
          <>
            <p className="text-[11px] text-fg-muted mb-2">
              {state.content.length < Math.max(state.chars, evidence.chars)
                ? t('chat.evidenceTruncated', { shown: state.content.length, total: Math.max(state.chars, evidence.chars) })
                : t('chat.evidenceNote')}
            </p>
            <pre className="text-[11px] font-mono whitespace-pre-wrap break-all text-fg-secondary bg-bg-panel/60 border border-glass-border rounded-lg p-2.5">{state.content}</pre>
          </>
        )}
      </div>
    </Modal>
  );
}
