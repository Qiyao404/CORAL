import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate, useParams } from 'react-router-dom';
import {
  ArrowLeft, Send, Mic, MicOff, CheckCircle2, Eye, Code2, Loader2,
  FileCode2, AlertTriangle, ChevronDown, ChevronRight,
} from 'lucide-react';
import { api } from '../api/client';
import { useI18n } from '../i18n';
import { Card, Button, Tag, Textarea, Modal, EmptyState } from '../components/ui';

const REQUIRED_LABEL: Record<string, string> = {
  name: 'skillbuilder.fieldName',
  description: 'skillbuilder.fieldDescription',
  execution_mode: 'skillbuilder.fieldExecutionMode',
  input_schema: 'skillbuilder.fieldInputSchema',
  output_schema: 'skillbuilder.fieldOutputSchema',
  tags: 'skillbuilder.fieldTags',
};

const OPTIONAL_LABEL: Record<string, string> = {
  script_content: 'skillbuilder.fieldScriptContent',
};

interface ConversationMsg {
  role: 'user' | 'assistant';
  content: string;
  timestamp: string;
}

export default function SkillBuilderPage() {
  const { t } = useI18n();
  const navigate = useNavigate();
  const { sessionId: urlSessionId } = useParams<{ sessionId: string }>();
  const [sessionId, setSessionId] = useState<string>();
  const [retry, setRetry] = useState(0);
  const [conversation, setConversation] = useState<ConversationMsg[]>([]);
  const [draft, setDraft] = useState<any>({});
  const [filled, setFilled] = useState<string[]>([]);
  const [pending, setPending] = useState<string[]>(['name', 'description', 'execution_mode']);
  const [readyToPreview, setReadyToPreview] = useState(false);
  const [preview, setPreview] = useState('');
  const [showPreview, setShowPreview] = useState(false);
  const [scriptOpen, setScriptOpen] = useState(true);

  const { state, key } = useLocation();
  const [input, setInput] = useState('');
  const request = useRef(0);
  const canSend = !urlSessionId || sessionId === urlSessionId;
  const [sending, setSending] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [error, setError] = useState('');

  const recogRef = useRef<any>(null);
  const [listening, setListening] = useState(false);
  const conversationRef = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const speechSupported = typeof window !== 'undefined' && (
    (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition
  );

  // 是否需要脚本（script / hybrid 模式）
  const needsScript = draft.executionMode === 'script' || draft.executionMode === 'hybrid';
  const hasScript = !!(draft.scriptContent && String(draft.scriptContent).trim());
  const scriptMissing = needsScript && !hasScript;

  // 是否所有必填字段都已 filled
  const allRequired = useMemo(
    () => Object.keys(REQUIRED_LABEL).every(f => filled.includes(f)),
    [filled]
  );
  // 真的能提交：必填全 OK + 脚本（如需要）已生成
  const canCommit = allRequired && !scriptMissing && draft.name && draft.description;

  useEffect(() => {
    if (urlSessionId && sessionId === urlSessionId) return;
    let current = true;
    setSessionId(undefined);
    if (!urlSessionId) {
      setDraft({});
      setFilled([]);
      setConversation([{ role: 'assistant', content: t('skillbuilder.welcomeMessage'), timestamp: new Date().toISOString() }]);
      setInput(typeof state?.method === 'string' ? state.method : '');
      setError('');
      return;
    }
    setError('');
    const load = async () => {
      if (!current) return;
      try {
        const s = await api.getBuilderSession(urlSessionId);
        if (!current) return;
        setSessionId(urlSessionId);
        setDraft(s.draft || {});
        setFilled(s.draftFilledFields || []);
        setPending(s.pendingFields || []);
        setConversation(s.conversation?.length ? s.conversation : [{
          role: 'assistant', content: t('skillbuilder.welcomeMessage'), timestamp: new Date().toISOString(),
        }]);
      } catch (err: any) {
        if (current) setError(t('skillbuilder.readFailed') + ' ' + err.message);
      }
    };
    queueMicrotask(load);
    return () => { current = false; };
  }, [urlSessionId, retry, key]);

  useEffect(() => () => { request.current++; }, [key]);

  useEffect(() => {
    const el = conversationRef.current;
    if (el && follow.current) el.scrollTop = el.scrollHeight;
  }, [conversation, sending]);

  const send = async () => {
    if (!input.trim() || sending || committing || !canSend) return;
    const token = ++request.current;
    const text = input.trim();
    follow.current = true;
    setSending(true);
    setError('');
    try {
      // 首次发送才持久化。请求未送达时保留同一编号和输入，避免反复创建空白草稿。
      const id = sessionId ?? (await api.createBuilderSession()).sessionId;
      if (request.current !== token) return;
      if (!id) throw new Error(t('skillbuilder.createSessionFailed'));
      setSessionId(id);
      const res = await api.sendBuilderMessage(id, text);
      if (request.current !== token) return;
      setInput(value => value.trim() === text ? '' : value);
      setConversation(res.conversation || []);
      setDraft(res.draft || {});
      setFilled(res.draftFilledFields || []);
      setPending(res.pendingFields || []);
      setReadyToPreview(Boolean(res.readyToPreview));
      if (!urlSessionId) navigate('/skill-builder/' + encodeURIComponent(id), { replace: true });
    } catch (err: any) {
      if (request.current === token) setError(err.message || t('skillbuilder.sendFailed'));
    } finally {
      if (request.current === token) setSending(false);
    }
  };

  const startVoice = () => {
    const SR: any = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    if (!SR) return;
    const rec = new SR();
    rec.lang = 'zh-CN';
    rec.continuous = false;
    rec.onresult = (e: any) => {
      const t = e.results[0]?.[0]?.transcript || '';
      setInput(prev => prev ? (prev + ' ' + t) : t);
    };
    rec.onend = () => setListening(false);
    rec.onerror = () => setListening(false);
    rec.start();
    recogRef.current = rec;
    setListening(true);
  };

  const stopVoice = () => {
    try { recogRef.current?.stop?.(); } catch { /* */ }
    setListening(false);
  };

  const openPreview = async () => {
    if (!sessionId) return;
    try {
      const res = await api.getBuilderPreview(sessionId);
      setPreview(res.skillMd || '');
      setShowPreview(true);
    } catch (err: any) {
      setError(err.message);
    }
  };

  const commit = async (overwrite = false) => {
    if (!sessionId) return;
    setCommitting(true);
    setError('');
    try {
      await api.commitBuilder(sessionId, overwrite);
      navigate('/skills');
    } catch (err: any) {
      if (err.status === 409) {
        if (confirm(t('skillbuilder.overwriteConfirm', { name: draft.name }))) {
          await commit(true);
          return;
        }
      } else {
        setError(err.message || t('skillbuilder.commitFailed'));
      }
    } finally {
      setCommitting(false);
    }
  };

  const fields = needsScript ? { ...REQUIRED_LABEL, ...OPTIONAL_LABEL } : REQUIRED_LABEL;
  const complete = (key: string) => key === 'script_content' ? hasScript : filled.includes(key);

  return (
    <div className="work-page skill-builder h-dvh flex flex-col">
      <div className="work-heading">
        <div>
          <button
            onClick={() => navigate('/skills')}
            className="text-sm text-fg-muted hover:text-fg-primary flex items-center gap-1 mb-1 cursor-pointer"
          >
            <ArrowLeft className="w-4 h-4" /> {t('skillbuilder.backToSkills')}
          </button>
          <h1 className="text-xl font-heading font-bold text-fg-primary">{t('skillbuilder.title')}</h1>
          <p className="text-fg-muted text-xs mt-0.5">{t('skillbuilder.subtitle')}</p>
        </div>
        <div className="flex items-center gap-2">
          <Button
            variant="ghost"
            size="sm"
            icon={<Eye className="w-4 h-4" />}
            onClick={openPreview}
            disabled={!sessionId || !draft.name || sending || committing}
          >
            {t('skillbuilder.preview')}
          </Button>
          <Button
            disabled={!sessionId || !canCommit || sending}
            loading={committing}
            size="sm"
            icon={<CheckCircle2 className="w-4 h-4" />}
            onClick={() => commit(false)}
          >
            {t('skillbuilder.submit')}
          </Button>
        </div>
      </div>

      <div className="mb-5 flex flex-wrap gap-x-5 gap-y-2 items-center text-[13px] text-fg-muted" role="status">
        {canSend && <span>{t('skillbuilder.requiredFields', {
          filled: Object.keys(fields).filter(complete).length, total: Object.keys(fields).length,
        })}</span>}
        {canSend && Object.entries(fields).map(([key, label]) => (
          <span key={key} className="flex items-center gap-1.5">
            {complete(key) ? <CheckCircle2 className="w-3.5 h-3.5 text-status-success" /> : <span className="w-3 h-3 border border-fg-muted/45 rounded-full" />}
            {t(label)}
          </span>
        ))}
        {!canSend && !error && <span>{t('app.loading')}</span>}
      </div>

      <div className="flex-1 grid grid-cols-2 gap-4 min-h-0">
        {/* 左：对话区 */}
        <Card className="!p-0 flex flex-col min-h-0">
          <div className="px-4 py-3 border-b border-glass-border text-sm font-semibold text-fg-primary flex items-center justify-between">
            <span>{t('skillbuilder.conversationArea')}</span>
            <span className="text-xs font-normal text-fg-muted">{t('skillbuilder.messageCount', { n: conversation.length })}</span>
          </div>
          <div ref={conversationRef} className="flex-1 overflow-auto p-4 space-y-3 min-h-0"
            onScroll={e => {
              const el = e.currentTarget;
              follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
            }}>
            {conversation.length === 0 ? (
              <EmptyState title={t('skillbuilder.conversationEmptyTitle')} description={t('skillbuilder.conversationEmptyDesc')} />
            ) : conversation.map((m, i) => (
              <div key={i} className={`flex ${m.role === 'user' ? 'justify-end' : 'justify-start'}`}>
                <div className={`max-w-md rounded-2xl px-4 py-2 text-sm ${
                  m.role === 'user'
                    ? 'bg-bg-raise text-fg-primary'
                    : 'text-fg-primary !px-0'
                }`}>
                  <div className="whitespace-pre-wrap break-words leading-6">{m.content}</div>
                </div>
              </div>
            ))}
            {sending && (
              <div className="flex justify-start">
                <div className="glass rounded-2xl px-4 py-2 text-sm flex items-center gap-2">
                  <Loader2 className="w-3 h-3 animate-spin" /> {t('skillbuilder.thinking')}
                </div>
              </div>
            )}
          </div>
          <div className="builder-compose">
            <Textarea
              rows={!sessionId && state?.method ? 5 : 2}
              value={input}
              onChange={e => setInput(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  send();
                }
              }}
              aria-label={t('skillbuilder.inputPlaceholder')}
              placeholder={t('skillbuilder.inputPlaceholder')}
              className="!h-auto"
            />
            {speechSupported && (
              <Button
                variant={listening ? 'danger' : 'secondary'}
                size="md"
                onClick={listening ? stopVoice : startVoice}
                icon={listening ? <MicOff className="w-4 h-4" /> : <Mic className="w-4 h-4" />}
              >
                {listening ? t('skillbuilder.stopVoice') : t('skillbuilder.voice')}
              </Button>
            )}
            <Button onClick={send} disabled={!canSend || committing || !input.trim()} loading={sending} icon={<Send className="w-4 h-4" />}>{t('skillbuilder.send')}</Button>
          </div>
        </Card>

        {/* 右：实时草稿 + 脚本 */}
        <Card className="!p-0 flex flex-col min-h-0">
          <div className="px-4 py-3 border-b border-glass-border text-sm font-semibold text-fg-primary flex items-center justify-between">
            <span className="flex items-center gap-2">
              <Code2 className="w-4 h-4" /> {t('skillbuilder.liveDraft')}
            </span>
            {draft.executionMode && (
              <Tag variant={needsScript ? 'info' : 'default'}>
                mode: {draft.executionMode}
              </Tag>
            )}
          </div>
          <div className="flex-1 overflow-auto min-h-0 flex flex-col">
            <div className="p-4 font-mono text-xs text-fg-secondary whitespace-pre-wrap">
              <DraftPreview draft={draft} filled={filled} />
            </div>

            {/* 脚本预览面板（仅在 script/hybrid 模式或已生成脚本时显示） */}
            {(needsScript || hasScript) && (
              <div className="border-t border-glass-border">
                <button
                  type="button"
                  onClick={() => setScriptOpen(v => !v)}
                  className="w-full px-4 py-3 flex items-center justify-between text-sm hover:bg-bg-elev/30 cursor-pointer transition-colors"
                >
                  <span className="flex items-center gap-2 font-semibold text-fg-primary">
                    {scriptOpen ? <ChevronDown className="w-4 h-4" /> : <ChevronRight className="w-4 h-4" />}
                    <FileCode2 className="w-4 h-4" />
                    scripts/main.py
                    {hasScript ? (
                      <Tag variant="success">
                        {t('skillbuilder.lineCount', { n: String(draft.scriptContent).split('\n').length })}
                      </Tag>
                    ) : (
                      <Tag variant="danger">{t('skillbuilder.missing')}</Tag>
                    )}
                  </span>
                </button>
                {scriptOpen && (
                  <div className="px-4 pb-4">
                    {scriptMissing ? (
                      <div className="p-3 rounded-lg bg-status-danger/10 border border-status-danger/30 text-status-danger text-xs flex items-start gap-2">
                        <AlertTriangle className="w-4 h-4 mt-0.5 shrink-0" />
                        <div className="flex-1 min-w-0">
                          <p className="font-semibold mb-1">{t('skillbuilder.scriptMissingTitle')}</p>
                          <p className="text-fg-secondary mb-2">
                            {t('skillbuilder.scriptMissingMode')} <span className="font-mono">{draft.executionMode}</span>{t('skillbuilder.scriptMissingNeed')}{' '}
                            {t('skillbuilder.scriptMissingTell')} <span className="font-mono">{t('skillbuilder.scriptQuote1')}</span>{t('skillbuilder.scriptMissingRegen')}
                          </p>
                          <p className="text-fg-muted">
                            {t('skillbuilder.scriptAltPre')} <span className="italic">{t('skillbuilder.scriptQuote2')}</span>{t('skillbuilder.scriptAltPost')}
                          </p>
                        </div>
                      </div>
                    ) : (
                      <pre className="text-xs font-mono bg-bg-panel/60 border border-glass-border rounded-lg p-3 overflow-auto max-h-64 text-fg-primary">
                        {String(draft.scriptContent || '').slice(0, 5000)}
                        {String(draft.scriptContent || '').length > 5000 ? '\n\n' + t('skillbuilder.scriptTruncated') : ''}
                      </pre>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        </Card>
      </div>

      {error && (
        <div className="work-error" role="alert">
          {error}
          {!canSend && <button onClick={() => setRetry(n => n + 1)}>{t('tasks.retry')}</button>}
        </div>
      )}

      <Modal
        open={showPreview}
        onClose={() => setShowPreview(false)}
        title={t('skillbuilder.previewTitle')}
        width="max-w-3xl"
      >
        <pre className="bg-bg-panel/60 rounded-lg p-4 text-xs text-fg-secondary overflow-auto max-h-[60vh] font-mono whitespace-pre-wrap">
          {preview || t('skillbuilder.noPreview')}
        </pre>
        {hasScript && (
          <div className="mt-3">
            <p className="text-xs text-fg-muted mb-2 flex items-center gap-1">
              <FileCode2 className="w-3 h-3" /> {t('skillbuilder.scriptRealPath')}
            </p>
            <pre className="bg-bg-panel/60 rounded-lg p-4 text-xs text-fg-secondary overflow-auto max-h-[40vh] font-mono whitespace-pre-wrap">
              {String(draft.scriptContent || '')}
            </pre>
          </div>
        )}
      </Modal>
    </div>
  );
}

function DraftPreview({ draft, filled }: { draft: any; filled: string[] }) {
  const { t } = useI18n();
  if (!draft || Object.keys(draft).length === 0) {
    return <span className="text-fg-disabled">{t('skillbuilder.draftEmpty')}</span>;
  }

  const lines: Array<{ key: string; text: string }> = [{ key: '_open', text: '---' }];
  if (draft.name) lines.push({ key: 'name', text: `name: ${draft.name}` });
  if (draft.version) lines.push({ key: 'version', text: `version: "${draft.version}"` });
  if (draft.description) lines.push({ key: 'description', text: `description: ${JSON.stringify(draft.description)}` });
  if (draft.domain) lines.push({ key: 'domain', text: `domain: ${draft.domain}` });
  if (draft.executionMode) lines.push({ key: 'execution_mode', text: `execution_mode: ${draft.executionMode}` });
  if (draft.tags?.length) lines.push({ key: 'tags', text: `tags: [${draft.tags.join(', ')}]` });
  if (draft.inputSchema && Object.keys(draft.inputSchema.properties || {}).length > 0) {
    lines.push({ key: 'input_schema', text: `input_schema:\n${indent(JSON.stringify(draft.inputSchema, null, 2), 2)}` });
  }
  if (draft.outputSchema && Object.keys(draft.outputSchema.properties || {}).length > 0) {
    lines.push({ key: 'output_schema', text: `output_schema:\n${indent(JSON.stringify(draft.outputSchema, null, 2), 2)}` });
  }
  if (draft.executionMode === 'script' || draft.executionMode === 'hybrid') {
    lines.push({ key: 'script_entry', text: `script_entry: ${draft.scriptEntry || 'scripts/main.py'}` });
  }
  lines.push({ key: '_close', text: '---' });
  lines.push({ key: '_gap', text: '' });
  lines.push({ key: 'promptContent', text: draft.promptContent || t('skillbuilder.promptPending') });

  return (
    <>
      {lines.map((line, idx) => {
        const isFilled = filled.includes(line.key);
        const isMeta = line.key.startsWith('_');
        return (
          <div
            key={idx}
            className={`${isFilled ? 'text-fg-primary' : isMeta ? 'text-fg-muted' : 'text-fg-secondary'}`}
            style={{ whiteSpace: 'pre-wrap' }}
          >
            {line.text}
          </div>
        );
      })}
    </>
  );
}

function indent(text: string, n: number): string {
  const sp = ' '.repeat(n);
  return text.split('\n').map(l => sp + l).join('\n');
}
