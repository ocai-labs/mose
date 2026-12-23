import { useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { CallCard } from '@/components/call-card.tsx';
import { DocViewer } from '@/components/doc-card.tsx';
import { FailureToast } from '@/components/failure-toast.tsx';
import { NoticeToasts } from '@/components/notify/notice-toasts.tsx';
import { SearchDialog } from '@/components/search-dialog.tsx';
import { SettingsDialog, type SettingsPage } from '@/components/settings/index.tsx';
import { Shell } from '@/components/shell/shell.tsx';
import { TooltipProvider } from '@/components/ui/tooltip';
import { type PageApi, PageContext } from '@/hooks/use-page.ts';
import { useServices } from '@/lib/connection/context.ts';
import { type HitTarget, initialNav, navigate } from '@/lib/navigation.ts';

/**
 * The signed-in app: page navigation, the shell's layout, and what floats above it (settings, search, the document
 * viewer, the failure toast, the notices, the call card).
 */
export function App() {
  const { session } = useServices();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsPage, setSettingsPage] = useState<SettingsPage>();
  const [nav, dispatch] = useReducer(navigate, initialNav);
  const [doc, setDoc] = useState<{ docId: string; title: string; open: boolean }>();
  const [searchOpen, setSearchOpen] = useState(false);
  const column = useRef<HTMLDivElement>(null);
  // Opening a conversation from anywhere (the list, a notice, a search hit) brings the chat back.
  useEffect(() => session.onOpen(() => dispatch({ type: 'conversation' })), [session]);
  const pageApi = useMemo(
    (): PageApi => ({
      page: nav.page,
      section: nav.section,
      query: nav.query,
      ...(nav.file ? { file: nav.file } : {}),
      ...(nav.fileSeq ? { fileSeq: nav.fileSeq } : {}),
      ...(nav.folder ? { folder: nav.folder } : {}),
      go: page => dispatch({ type: 'page', page }),
      openSection: section => dispatch({ type: 'section', section }),
      setQuery: query => dispatch({ type: 'query', query }),
      openFile: path => dispatch({ type: 'file', path }),
      openFolder: path => dispatch({ type: 'folder', path }),
      openDoc: (docId, title) => setDoc({ docId, title, open: true }),
      openSearch: () => setSearchOpen(true),
      openSettings: page => {
        setSettingsPage(page);
        setSettingsOpen(true);
      },
    }),
    [nav],
  );
  const openHit = (target: HitTarget) => {
    if (target.type === 'conversation') session.openLinked(target.id);
    else if (target.type === 'doc') pageApi.openDoc(target.docId, target.title);
    else pageApi.openFile(target.path);
  };
  // Ctrl/Cmd+K opens search from anywhere.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setSearchOpen(true);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  return (
    <PageContext value={pageApi}>
      <TooltipProvider>
        <Shell page={nav.page} column={column} onSettings={() => pageApi.openSettings()} />
        <SettingsDialog
          open={settingsOpen}
          page={settingsPage}
          onOpenChange={open => {
            setSettingsOpen(open);
            if (!open) setSettingsPage(undefined);
          }}
        />
        <SearchDialog open={searchOpen} onOpenChange={setSearchOpen} onSelect={openHit} />
        {doc && (
          <DocViewer
            docId={doc.docId}
            title={doc.title}
            open={doc.open}
            onOpenChange={open => setDoc({ ...doc, open })}
          />
        )}
        <FailureToast column={column} />
        <NoticeToasts column={column} />
        <CallCard column={column} />
      </TooltipProvider>
    </PageContext>
  );
}
