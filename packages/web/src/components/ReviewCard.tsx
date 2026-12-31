import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { ChevronRight, FileDiff, FileText, FolderOpen, ShieldAlert } from 'lucide-react';
import { useI18n } from '../i18n';
import type { deriveRunView } from '../hooks/useRunStream';
import { describeAction } from './ExecutionLog';
import { AssistantDialog } from './AssistantDialog';
import { DiffWithComments } from './DiffWithComments';
import { mergeReason, reasonRoom, type LineComment } from './diff-comments';

export function ReviewCard({ a, onDecide }: {
  a: ReturnType<typeof deriveRunView>['pendingApprovals'][number];
  onDecide: (approvalId: string, approved: boolean, reason?: string) => Promise<void>;
}) {
  const { t } = useI18n();
  const [params] = useSearchParams();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [comments, setComments] = useState<LineComment[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [failure, setFailure] = useState('');
  const path = ['fs_write', 'fs_edit', 'docx_write'].includes(a.tool) && typeof a.input?.path === 'string' ? a.input.path : '';
  const action = describeAction({ tool: a.tool, inputPreview: JSON.stringify(a.input) }, t).text;
  const target = params.get('approval');
  useEffect(() => { if (target === a.approvalId) setOpen(true); }, [target, a.approvalId]);
  const submit = async (approved: boolean) => {
    if (submitting) return;
    setSubmitting(true);
    setFailure('');
    try {
      await onDecide(a.approvalId, approved, approved ? undefined : mergeReason(reason, comments));
      setOpen(false);
    } catch (err: any) {
      setFailure(t('chat.approvalFailed', { message: err.message }));
      setSubmitting(false);
    }
  };
  const heading = path ? <div className="review-file">
    <FileText size={38} strokeWidth={1.5} />
    <div><h3>{path}</h3>
      <p>{a.workspaceName && <><FolderOpen size={15} />{a.workspaceName}</>}
        {a.fileAction && <span>{t(a.fileAction === 'modify' ? 'chat.replaceFile' : 'chat.createFile')}</span>}
      </p>
    </div>
  </div> : <h3><ShieldAlert size={20} />{t('chat.approvalNeeded', { tool: action })} <code>{a.tool}</code></h3>;
  const actions = <>
    {submitting && <span role="status">{t('approvals.sending')}</span>}
    <button className="soft-action" disabled={submitting} onClick={() => submit(false)}>
      {t(a.fileAction === 'modify' ? 'chat.keepFile' : a.fileAction === 'create' ? 'chat.noCreate' : 'chat.reject')}
    </button>
    <button className="warm-action" disabled={submitting} onClick={() => submit(true)}>
      {t(path ? 'chat.acceptFile' : 'chat.approveExecution')}
    </button>
  </>;
  const review = <>
    {a.diff ? <DiffWithComments compact={!!path && a.tool !== 'docx_write'} diff={a.diff} comments={comments} onChange={setComments} maxHeight="" />
      : <pre className="whitespace-pre-wrap break-words text-sm">{JSON.stringify(a.input, null, 2)}</pre>}
    <input className="review-reason" value={reason} disabled={submitting} aria-label={t('chat.rejectReasonPlaceholder')}
      maxLength={reasonRoom(comments)} placeholder={t('chat.rejectReasonPlaceholder')} onChange={e => setReason(e.target.value)} />
  </>;
  const title = t(path ? 'follow.review' : 'follow.inspect');
  return (
    <div className="review-card">
      {path && <span className="sr-only">{t('chat.approvalNeeded', { tool: action })}</span>}
      {heading}
      {a.alwaysConfirm && <p className="text-status-warn text-sm">{t('chat.approvalHumanOnly')}</p>}
      {!path && !open && review}
      {failure && !open && <p role="alert">{failure}</p>}
      <footer>
        <button className="review-open" onClick={() => setOpen(true)}><FileDiff size={16} />{title}<ChevronRight size={15} /></button>
        {!open && actions}
      </footer>
      {open && <AssistantDialog title={title} drawer close={() => setOpen(false)} footer={actions}>
        {heading}
        {a.alwaysConfirm && <p className="text-status-warn text-sm">{t('chat.approvalHumanOnly')}</p>}
        {review}
        {failure && <p role="alert">{failure}</p>}
      </AssistantDialog>}
    </div>
  );
}
