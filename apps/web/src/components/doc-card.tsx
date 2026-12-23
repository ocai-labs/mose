import type { ChatItem, DocContent } from '@mose/protocol';
import { Check, Copy, Download, FileText } from 'lucide-react';
import { useState } from 'react';
import { NotConnected } from '@/components/not-connected.tsx';
import { Button } from '@/components/ui/button';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { usePage } from '@/hooks/use-page.ts';
import { useRequest } from '@/hooks/use-request.ts';
import { copyText } from '@/lib/clipboard.ts';
import { useServices, useSituation } from '@/lib/connection/context.ts';
import { formatAt } from '@/lib/format.ts';
import { t } from '@/lib/i18n.ts';
import { LoadError } from './load-error.tsx';
import { MarkdownContent } from './message-markdown.tsx';

export type DocItem = Extract<ChatItem, { kind: 'doc' }>;

const docTime = (iso: string) =>
  formatAt(iso, undefined, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });

/** Title as a file name Windows and macOS both accept. */
export const docFileName = (title: string) =>
  `${
    title
      // biome-ignore lint/suspicious/noControlCharactersInRegex: replaces C0 control characters (and reserved filename characters) in download names
      .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
      .trim()
      .slice(0, 80) || 'document'
  }.md`;

export interface DocViewerProps {
  docId: string;
  title: string;
  open: boolean;
  onOpenChange(open: boolean): void;
}

/** The side sheet PageApi.openDoc opens, with copy and download of the original Markdown. */
export function DocViewer({ docId, title, open, onOpenChange }: DocViewerProps) {
  const { session } = useServices();
  const offline = useSituation().blocked.actions;
  const [copied, setCopied] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  // Always the current text: a later write may have updated it since the card was made.
  const [{ data: doc, error, unavailable }, , retry] = useRequest<DocContent>(
    open && !offline ? () => session.domains.preview.getDoc(docId) : undefined,
    [session, docId, open, offline],
    true,
  );
  const copy = () => {
    if (!doc) return;
    void copyText(doc.markdown).then(
      () => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      },
      () => session.fail(t('Copy failed, try again')),
    );
  };
  const download = () => {
    if (!doc) return;
    const url = URL.createObjectURL(new Blob([doc.markdown], { type: 'text/markdown;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = docFileName(doc.title);
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  // Offline nothing is asked and the line stays empty: the status line under the agent's name says why.
  const quiet = Boolean(error || offline || unavailable);
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent side="right" className="gap-0 data-[side=right]:w-full data-[side=right]:sm:max-w-2xl">
        <SheetHeader className="border-b pr-12">
          <SheetTitle className="truncate">{doc?.title ?? title}</SheetTitle>
          <SheetDescription>
            {doc ? t('Updated {time}', { time: docTime(doc.updatedAt) }) : quiet ? '' : t('Loading…')}
          </SheetDescription>
          <div className="mt-2 flex gap-2">
            <Button variant="outline" size="sm" disabled={!doc} onClick={copy}>
              {copied ? <Check /> : <Copy />}
              {copied ? t('Copied') : t('Copy')}
            </Button>
            <Button variant="outline" size="sm" disabled={!doc} onClick={download}>
              <Download />
              {t('Download .md')}
            </Button>
          </div>
          <input
            type="search"
            aria-label={t('Find in document')}
            placeholder={t('Find in document')}
            value={searchQuery}
            onChange={event => setSearchQuery(event.target.value)}
            className="mt-2 rounded-md border bg-transparent px-3 py-1.5 text-subheadline"
          />
        </SheetHeader>
        <ScrollArea className="min-h-0 flex-1">
          {unavailable && <NotConnected />}
          {error && <LoadError reason={error} onRetry={retry} />}
          {doc && !error && (
            <MarkdownContent text={doc.markdown} searchQuery={searchQuery} basePath={docId} className="px-6 py-5" />
          )}
        </ScrollArea>
      </SheetContent>
    </Sheet>
  );
}

/** A document in the conversation: title, and "Document" with its time; opens the page's document viewer. */
export function DocCard({ item }: { item: DocItem }) {
  const page = usePage();
  return (
    <button
      type="button"
      data-kind="doc"
      title={item.summary || item.title}
      onClick={() => page.openDoc(item.docId, item.title)}
      className="flex w-fit min-w-0 max-w-[min(85%,22rem)] items-center gap-2.5 rounded-2xl bg-secondary py-2 pr-4 pl-2 text-left hover:bg-accent"
    >
      <span className="grid size-8 shrink-0 place-items-center rounded-full bg-background text-muted-foreground [&_svg]:size-4">
        <FileText aria-hidden />
      </span>
      <span className="min-w-0">
        <span className="block truncate font-medium text-subheadline">{item.title}</span>
        <span className="block truncate text-caption-1 text-muted-foreground">
          {t('Document · {time}', { time: docTime(item.updatedAt) })}
        </span>
      </span>
    </button>
  );
}
