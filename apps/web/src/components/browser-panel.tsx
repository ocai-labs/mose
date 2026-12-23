import { Check, Copy, Hand, Monitor, PanelLeftOpen, X } from 'lucide-react';
import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { hostOf, isBrowserStep, isStep, type StepItem, stepsUrl } from '@/lib/chat/stream.ts';
import { browserWait } from '@/lib/chat/turn.ts';
import { copyText } from '@/lib/clipboard.ts';
import { useAppState, useConversation, useServices, useSituation } from '@/lib/connection/context.ts';
import { t } from '@/lib/i18n.ts';
import { BrowserView } from './browser-view.tsx';

/**
 * The split view's browser: a title bar with Take over / Hand back, the live browser over noVNC, and a line on what
 * the agent waits for. While the user holds the browser the agent's control is revoked until they hand it back. The
 * page's address can be copied from the title bar, and a page's JavaScript dialog (alert, confirm, …) is answered
 * under the browser by the user who holds it.
 */
export function BrowserPanel({
  onClose,
  onShowSide,
}: {
  onClose(): void;
  /** Set while the chat beside the browser is folded away: brings it back. */
  onShowSide?: (() => void) | undefined;
}) {
  const { session } = useServices();
  const holder = useAppState(state => state.holder);
  const page = useAppState(state => state.browser);
  const [copied, setCopied] = useState(false);
  const chat = useConversation();
  const user = holder === 'user';
  const offline = useSituation().blocked.actions;
  const wait = browserWait(chat.turn);
  // The page the agent's browser steps were last on.
  const site = hostOf(stepsUrl(chat.items.filter((item): item is StepItem => isStep(item) && isBrowserStep(item))));
  let state = t('Idle');
  if (user) state = t('Agent paused');
  else if (holder === 'agent') state = t('Agent in control');

  return (
    <section
      aria-label={t('Browser view')}
      className="flex min-w-0 flex-1 flex-col bg-background max-md:fixed max-md:inset-0 max-md:z-45"
    >
      <header className="flex items-center gap-3 border-b px-5 py-3 max-md:gap-1.5 max-md:p-2.5">
        {onShowSide && (
          <Button
            variant="ghost"
            size="icon-sm"
            className="-ml-2 max-md:hidden"
            aria-label={t('Show chat')}
            title={t('Show chat')}
            onClick={onShowSide}
          >
            <PanelLeftOpen />
          </Button>
        )}
        <div className="min-w-0 flex-1 max-md:max-w-[calc(100vw-12.5rem)]">
          <div className="truncate font-medium">{user ? t('You are in control') : t('Browser')}</div>
          <div className="flex items-center gap-1.5 truncate text-caption-1 text-muted-foreground">
            <Monitor className="size-3.5 shrink-0" />
            <span className="truncate">{site ? `${state} · ${site}` : state}</span>
          </div>
        </div>
        {page?.url && (
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={t('Copy page link')}
            onClick={() => {
              void copyText(page.url)
                .then(() => setCopied(true))
                .catch(() => session.fail(t('Copy failed, try again')));
            }}
          >
            {copied ? <Check /> : <Copy />}
          </Button>
        )}
        {user ? (
          <Button size="lg" className="rounded-full px-4" disabled={offline} onClick={() => session.release()}>
            <Check />
            {t('Done, hand back to agent')}
          </Button>
        ) : (
          <Button size="lg" className="rounded-full px-4" disabled={offline} onClick={() => session.takeover()}>
            <Hand />
            {t('Take over browser')}
          </Button>
        )}
        <Button
          variant="ghost"
          size="icon"
          className="rounded-full"
          aria-label={user ? t('Close and hand back to agent') : t('Close browser view')}
          title={user ? t('Close and hand back to agent') : undefined}
          onClick={onClose}
        >
          <X />
        </Button>
      </header>
      <BrowserView userControls={user} />
      {page?.dialog && (
        <div role="alertdialog" className="flex items-center gap-3 border-t bg-secondary px-5 py-3 text-subheadline">
          <span className="min-w-0 flex-1 truncate">
            {t('Page dialog · {type}: {message}', { type: page.dialog.type, message: page.dialog.message })}
          </span>
          {/* The host answers a page dialog only for the user who holds the browser. */}
          <Button size="sm" disabled={offline || !user} onClick={() => session.answerDialog(true)}>
            {t('Confirm')}
          </Button>
          <Button size="sm" variant="outline" disabled={offline || !user} onClick={() => session.answerDialog(false)}>
            {t('Cancel')}
          </Button>
        </div>
      )}
      <p className="border-t px-5 py-2 text-caption-1 text-muted-foreground">
        {wait?.text ? t('The agent is waiting for you: {request}. ', { request: wait.text.replace(/[.。]$/, '') }) : ''}
        {user
          ? t('Your mouse and keyboard go to the browser. When you are done, select Done to hand back to the agent.')
          : t('After taking over you can use the browser directly; the agent pauses until you hand back.')}
      </p>
    </section>
  );
}
