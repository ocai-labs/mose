// The composer bar: something blocks the user and needs an action from them. One bar directly above the composer,
// never two: the situation's bar (the browser, no model) first, then the composer's own refused attachment (a
// short-lived red pill).
import { Hand, Info, KeyRound, type LucideIcon, X } from 'lucide-react';
import { type ReactNode, useEffect, useRef } from 'react';
import { Button } from '@/components/ui/button';
import type { BarKind } from '@/lib/chat/situation.ts';
import { browserWait } from '@/lib/chat/turn.ts';
import { useConversation, useServices } from '@/lib/connection/context.ts';
import { t } from '@/lib/i18n.ts';

interface ComposerBarProps {
  icon: LucideIcon;
  text: string;
  /** One solid pill button on the right; without it, onDismiss puts an × there. */
  action?: { label: string; run(): void } | undefined;
  onDismiss?: (() => void) | undefined;
  children?: ReactNode;
}

/** The bar's look: a warning icon, one sentence (two lines at most), and a button or ×. */
export function ComposerBar({ icon: Icon, text, action, onDismiss, children }: ComposerBarProps) {
  return (
    <div className="mb-2 flex flex-col gap-2 rounded-2xl border bg-popover px-4 py-2.5 text-popover-foreground text-subheadline">
      <div className="flex items-center gap-3">
        <Icon className="size-4 shrink-0 text-warning" />
        <span className="line-clamp-2 min-w-0 flex-1">{text}</span>
        {action ? (
          <Button type="button" size="sm" className="shrink-0 rounded-full" onClick={action.run}>
            {action.label}
          </Button>
        ) : (
          onDismiss && (
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              className="shrink-0 text-muted-foreground"
              aria-label={t('Dismiss')}
              onClick={onDismiss}
            >
              <X />
            </Button>
          )
        )}
      </div>
      {children}
    </div>
  );
}

/** The situation's bar: the user holds the browser, the browser waits for them, or no model is set up. */
export function SituationBar({ kind, onOpenBrowser }: { kind: BarKind; onOpenBrowser(): void }) {
  const { session } = useServices();
  const { turn } = useConversation();
  if (kind === 'noModel')
    return <ComposerBar icon={KeyRound} text={t('No model is set up yet. Choose one in Settings → AI services.')} />;
  if (kind === 'browserHeld')
    return (
      <ComposerBar
        icon={Hand}
        text={t("You control the browser. Hand it back when you're done so the agent can continue.")}
        action={{ label: t('Done, return control'), run: () => session.release() }}
      />
    );
  const reason = browserWait(turn)?.text ?? t('The browser needs your attention (sign-in, CAPTCHA, etc.)');
  return (
    <ComposerBar
      icon={Hand}
      text={t('{reason}. Take over, then hand it back.', { reason: reason.replace(/[.。]$/, '') })}
      action={{
        label: t('Take control'),
        run: () => {
          onOpenBrowser();
          session.takeover();
        },
      }}
    />
  );
}

/** How long a refused attachment's message stays (about 4.2 s). */
const ATTACHMENT_ERROR_MS = 4200;

/**
 * The composer's refused attachment (too large, too many, a type it cannot read): a small red pill centred above the
 * composer, without an ×, that goes by itself.
 */
export function AttachmentError({ text, onGone }: { text: string; onGone(): void }) {
  const gone = useRef(onGone);
  gone.current = onGone;
  useEffect(() => {
    const timer = setTimeout(() => gone.current(), ATTACHMENT_ERROR_MS);
    return () => clearTimeout(timer);
  }, []);
  return (
    <div className="mb-3.5 flex justify-center">
      <div
        role="alert"
        className="flex max-w-full items-start gap-0.5 rounded-[12px] bg-destructive/15 px-2.5 py-2 text-destructive text-subheadline"
      >
        <span className="grid size-5 shrink-0 place-items-center">
          <Info className="size-3.5" />
        </span>
        <span>{text}</span>
      </div>
    </div>
  );
}
