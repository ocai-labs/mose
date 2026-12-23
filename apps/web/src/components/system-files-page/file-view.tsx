import type { FileAbout, SystemFileContent } from '@mose/protocol';
import { ArrowLeft, Copy, History, Lock, Pencil, RefreshCw, Save, X } from 'lucide-react';
import { useEffect, useMemo, useReducer, useState } from 'react';
import { LoadError } from '@/components/load-error.tsx';
import { MarkdownContent } from '@/components/message-markdown.tsx';
import { NotConnected } from '@/components/not-connected.tsx';
import { pageColumn } from '@/components/page-layout.tsx';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Textarea } from '@/components/ui/textarea';
import { useRequest } from '@/hooks/use-request.ts';
import { whenLabel } from '@/lib/chat/schedule.ts';
import { copyText } from '@/lib/clipboard.ts';
import { useServices, useSituation } from '@/lib/connection/context.ts';
import { t } from '@/lib/i18n.ts';
import {
  aboutLines,
  type EditorAction,
  EMPTY_EDITOR,
  editorReducer,
  fileErrorText,
  formatSize,
  isStaleRefusal,
  prettyJson,
  splitFrontmatter,
} from '@/lib/system-files.ts';
import { cn } from '@/lib/utils';
import { VersionHistory } from './version-history.tsx';

/** "About this file": shown above the content, never part of it. */
export function AboutNote({ about }: { about: FileAbout }) {
  const lines = aboutLines(about);
  return (
    <aside
      aria-label={t('About this file')}
      className="border-border border-l-2 pl-4 text-muted-foreground text-subheadline leading-relaxed"
    >
      <p>
        <strong className="font-semibold text-foreground">{t('About this file.')}</strong> {lines.purpose}
      </p>
      <p className="mt-1">{lines.note ? t('{meta}. {note}', { meta: lines.meta, note: lines.note }) : lines.meta}</p>
      <p className="mt-1 text-caption-1">{t('This description is not part of the file.')}</p>
    </aside>
  );
}

interface FileViewProps {
  path: string;
  /** Changes when the page's Refresh is pressed: the file is read again, an open draft stays as it is. */
  reloadSeq: number;
  onSaved(): void;
  onBack?: (() => void) | undefined;
}

/** One file: About note, rendered Markdown (or JSON), an editor for editable Markdown, and its version history. */
export function FileView({ path, reloadSeq, onSaved, onBack }: FileViewProps) {
  const { session } = useServices();
  const files = session.domains.systemFiles;
  const offline = useSituation().blocked.actions;
  const [{ data: file, error, unavailable }, setFile, retry] = useRequest<SystemFileContent>(
    offline ? undefined : () => files.read(path),
    [files, path, offline],
    true,
  );
  // The draft keeps the version it started from (a re-read meanwhile does not move it): Save sends that one.
  const [editor, dispatch] = useReducer(editorReducer, EMPTY_EDITOR);
  const draft = editor.draft?.text;
  const [saving, setSaving] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  // The page's Refresh: read the file again (the draft and its version stay).
  useEffect(() => {
    if (reloadSeq) retry();
  }, [reloadSeq, retry]);

  const name = path.split('/').pop() ?? '';
  const editable = file !== undefined && !file.readOnly && file.format === 'markdown' && !file.truncated;

  // Saving and restoring both answer with the new file; afterwards the editor closes. A failure keeps the draft; a
  // stale one offers to reload the file instead of a passing notice.
  const write = async (request: Promise<SystemFileContent>) => {
    setSaving(true);
    try {
      setFile({ data: await request });
      dispatch({ type: 'close' });
      onSaved();
    } catch (failure) {
      const message = (failure as Error).message;
      if (isStaleRefusal(message)) dispatch({ type: 'stale' });
      else session.fail(t('Not saved: {error}', { error: fileErrorText(message) }));
    } finally {
      setSaving(false);
    }
  };
  const save = () => {
    if (editor.draft) void write(files.write(path, editor.draft.text, editor.draft.version));
  };
  const restore = (hash: string) => {
    if (file) void write(files.restore(path, hash, file.version));
  };
  const reload = () => {
    dispatch({ type: 'reload' });
    retry();
  };

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <FileToolbar
        path={path}
        file={file}
        editable={editable}
        draft={draft}
        dispatch={dispatch}
        saving={saving}
        offline={offline}
        historyOpen={historyOpen}
        setHistoryOpen={setHistoryOpen}
        onSave={save}
        onBack={onBack}
      />
      <ScrollArea className="min-h-0 flex-1">
        <div className={cn(pageColumn({ width: 'medium' }), 'py-5')}>
          {unavailable && <NotConnected />}
          {error && <LoadError reason={fileErrorText(error)} onRetry={retry} />}
          {/* Offline nothing is asked and the area stays empty: the status line under the agent's name says why. */}
          {!file && !error && !unavailable && !offline && (
            <p className="text-muted-foreground text-subheadline">{t('Loading…')}</p>
          )}
          {file && (
            <>
              <AboutNote about={file.about} />
              {editor.stale && <StaleNotice saving={saving} offline={offline} onReload={reload} />}
              {historyOpen && (
                <VersionHistory
                  history={file.history}
                  canRestore={editable && draft === undefined}
                  saving={saving || offline}
                  onRestore={restore}
                />
              )}
              {file.truncated && (
                <p className="mt-4 text-caption-1 text-muted-foreground">
                  {t('This file is large; only the beginning is shown.')}
                </p>
              )}
              {draft === undefined ? (
                <FileContent file={file} />
              ) : (
                <Textarea
                  value={draft}
                  onChange={event => dispatch({ type: 'change', text: event.target.value })}
                  aria-label={t('Edit {name}', { name })}
                  spellCheck={false}
                  className="mt-5 min-h-[50vh] font-mono text-subheadline leading-relaxed"
                />
              )}
              {editor.kept !== undefined && (
                <KeptDraft text={editor.kept} onDismiss={() => dispatch({ type: 'dismissKept' })} />
              )}
            </>
          )}
        </div>
      </ScrollArea>
    </div>
  );
}

interface FileToolbarProps {
  path: string;
  file: SystemFileContent | undefined;
  editable: boolean;
  draft: string | undefined;
  dispatch(action: EditorAction): void;
  saving: boolean;
  offline: boolean;
  historyOpen: boolean;
  setHistoryOpen(open: boolean): void;
  onSave(): void;
  onBack?: (() => void) | undefined;
}

/** The bar above a file: back (when narrow), its name and state, version history, and Edit or Cancel and Save. */
function FileToolbar(props: FileToolbarProps) {
  const { path, file, editable, draft, dispatch, saving, offline, historyOpen, setHistoryOpen, onBack } = props;
  const name = path.split('/').pop() ?? '';
  return (
    <div className="flex flex-wrap items-center gap-2 border-b px-4 py-2">
      {onBack && (
        <Button
          variant="ghost"
          size="icon"
          className="rounded-full"
          aria-label={t('Back to file list')}
          onClick={onBack}
        >
          <ArrowLeft />
        </Button>
      )}
      <span className="wrap-anywhere min-w-0 font-medium" title={path}>
        {name}
      </span>
      {file?.readOnly && (
        <Badge variant="outline" className="gap-1">
          <Lock className="size-3" />
          {t('Read-only')}
        </Badge>
      )}
      {file && (
        <span className="text-caption-1 text-muted-foreground">
          {t('Modified {time} · {size}', { time: whenLabel(file.modifiedAt), size: formatSize(file.size) })}
        </span>
      )}
      <span className="flex-1" />
      {file && file.history.length > 0 && (
        <Button variant={historyOpen ? 'secondary' : 'ghost'} size="sm" onClick={() => setHistoryOpen(!historyOpen)}>
          <History />
          {t('Version history · {count}', { count: file.history.length })}
        </Button>
      )}
      {file && editable && draft === undefined && (
        <Button variant="outline" size="sm" disabled={offline} onClick={() => dispatch({ type: 'edit', file })}>
          <Pencil />
          {t('Edit')}
        </Button>
      )}
      {draft !== undefined && (
        <>
          <Button variant="ghost" size="sm" disabled={saving} onClick={() => dispatch({ type: 'close' })}>
            <X />
            {t('Cancel')}
          </Button>
          <Button size="sm" disabled={saving || offline || draft === file?.content} onClick={props.onSave}>
            <Save />
            {saving ? t('Saving…') : t('Save')}
          </Button>
        </>
      )}
    </div>
  );
}

/** After a stale refusal: the file changed since the draft began. Reloading shows it and keeps the draft to copy. */
function StaleNotice({ saving, offline, onReload }: { saving: boolean; offline: boolean; onReload(): void }) {
  return (
    <div
      role="alert"
      className="mt-4 flex flex-wrap items-center gap-3 rounded-lg border border-destructive/40 p-3 text-subheadline"
    >
      <p className="min-w-0 flex-1">
        {t(
          'This file changed after you started editing. Reload it to see the latest version; your edit stays here to copy.',
        )}
      </p>
      <Button variant="outline" size="sm" disabled={saving || offline} onClick={onReload}>
        <RefreshCw />
        {t('Reload')}
      </Button>
    </div>
  );
}

/** The text of a draft that met a newer version, kept after the reload to copy from. */
function KeptDraft({ text, onDismiss }: { text: string; onDismiss(): void }) {
  const { session } = useServices();
  const [copied, setCopied] = useState(false);
  const copy = () => {
    void copyText(text).then(
      () => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      },
      () => session.fail(t('Copy failed, try again')),
    );
  };
  return (
    <section aria-label={t('Your unsaved edit')} className="mt-6 flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="flex-1 font-medium text-subheadline">{t('Your unsaved edit')}</h3>
        <Button variant="ghost" size="sm" onClick={copy}>
          <Copy />
          {copied ? t('Copied') : t('Copy')}
        </Button>
        <Button variant="ghost" size="sm" onClick={onDismiss}>
          <X />
          {t('Dismiss')}
        </Button>
      </div>
      <p className="text-caption-1 text-muted-foreground">
        {t('Copy what you need, then press Edit to change the latest version.')}
      </p>
      <Textarea
        value={text}
        readOnly
        aria-label={t('Your unsaved edit')}
        spellCheck={false}
        className="min-h-[30vh] font-mono text-subheadline leading-relaxed"
      />
    </section>
  );
}

/** The file as written: JSON pretty-printed, Markdown rendered with its frontmatter shown raw above it. */
function FileContent({ file }: { file: SystemFileContent }) {
  const parts = useMemo(() => (file.format === 'markdown' ? splitFrontmatter(file.content) : undefined), [file]);

  if (file.format === 'json') {
    return (
      <pre className="mt-5 overflow-auto rounded-lg border bg-muted/40 p-3 font-mono text-caption-1 leading-relaxed">
        {prettyJson(file.content)}
      </pre>
    );
  }
  if (!file.content.trim()) {
    return <p className="mt-5 text-muted-foreground text-subheadline">{t('(Empty file)')}</p>;
  }
  return (
    <>
      {parts?.frontmatter !== undefined && (
        <pre className="mt-5 overflow-auto rounded-lg border bg-muted/40 p-3 font-mono text-caption-1 leading-relaxed">
          {parts.frontmatter}
        </pre>
      )}
      <MarkdownContent text={parts?.body ?? ''} className="mt-5" />
    </>
  );
}
