import { Download, Eye, FileText, FolderOpen } from 'lucide-react';
import { useI18n } from '../i18n';

interface Artifact { name: string; rel: string; action?: string }

export function DeliveryFiles({ items, runId, source, workspace, preview }: {
  items?: Artifact[]; runId: string; source?: string | null; workspace?: string;
  preview: (rel: string, workspace?: string | null, runId?: string) => void;
}) {
  const { t } = useI18n();
  if (!items?.length) return null;
  return <div className="deliveries">
    {items.map(a => {
      const answer = a.action === 'download';
      const href = answer ? `/api/runs/${encodeURIComponent(runId)}/download`
        : source ? `/api/workspaces/${encodeURIComponent(source)}/raw?path=${encodeURIComponent(a.rel)}&download=1` : undefined;
      const open = () => preview(a.rel, source, answer ? runId : undefined);
      return <div className="delivery-file" key={a.rel}>
        <FileText strokeWidth={1.4} aria-hidden="true" />
        <div>
          <button onClick={open} title={a.rel}>{a.name}</button>
          <p>{!answer && <FolderOpen size={14} />}{answer ? t('chat.onThread') : workspace || a.rel}
            {a.action === 'modify' && <span> · {t('chat.actionModify')}</span>}
          </p>
        </div>
        <button className="soft-action" onClick={open} title={t('chat.clickToPreview', { file: a.rel })}><Eye size={17} />{t('chat.preview')}</button>
        {href && <a className="warm-action" href={href} download={a.name}><Download size={17} />{t('chat.download')}</a>}
      </div>;
    })}
  </div>;
}

// 文件正文可在预览和下载中完整阅读。保留文件外的结论，不把网页源码再铺满对话。
export function deliveredText(text: string, items: Artifact[] | undefined, fallback: string) {
  if (!items?.some(a => a.action === 'download')) return text;
  const first = text.search(/^(?: {0,3})(?:\x60{3,}|~{3,})/m);
  if (first < 0) return fallback;
  const last = text.trimEnd().split(/\r?\n {0,3}(?:\x60{3,}|~{3,})[ \t]*(?:\r?\n|$)/).at(-1);
  return [text.slice(0, first).trim(), last?.trim()].filter(Boolean).join('\n\n') || fallback;
}
