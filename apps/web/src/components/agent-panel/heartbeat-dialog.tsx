import { type HeartbeatView, MAIN } from '@mose/protocol';
import { MessageSquare } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { whenLabel } from '@/lib/chat/schedule.ts';
import { useServices, useSituation } from '@/lib/connection/context.ts';
import type { HeartbeatAction } from '@/lib/connection/session.ts';
import { t } from '@/lib/i18n.ts';
import { cn } from '@/lib/utils';

/** The status pill: running, scheduled or paused. */
function badge(heartbeat: HeartbeatView): [label: string, tone: string] {
  if (heartbeat.running) return [t('Running'), 'bg-primary/15 text-primary'];
  return heartbeat.status === 'paused'
    ? [t('Paused'), 'bg-muted text-muted-foreground']
    : [t('Scheduled'), 'bg-success/15 text-success'];
}

interface HeartbeatDialogProps {
  heartbeat: HeartbeatView | undefined;
  open: boolean;
  onClose(): void;
  /** Opens the main chat, where the review writes. */
  onOpen(conversation: string): void;
}

/**
 * The morning review, opened from its row in Upcoming: status,
 * when it runs, what it does, its last run, and Run now and Pause or Resume (never Cancel: it is built in). A refused
 * action comes back as the failure toast.
 */
export function HeartbeatDialog({ heartbeat, open, onClose, onOpen }: HeartbeatDialogProps) {
  const { session } = useServices();
  const offline = useSituation().blocked.actions;
  return (
    <Dialog
      open={open && heartbeat !== undefined}
      onOpenChange={next => {
        if (!next) onClose();
      }}
    >
      {heartbeat && (
        <DialogContent className="gap-4 sm:max-w-md">
          <HeartbeatDetails
            heartbeat={heartbeat}
            offline={offline}
            onAction={action => session.heartbeatAction(action)}
            onOpen={() => {
              onClose();
              onOpen(MAIN);
            }}
          />
        </DialogContent>
      )}
    </Dialog>
  );
}

export interface HeartbeatDetailsProps {
  heartbeat: HeartbeatView;
  offline: boolean;
  onAction(action: HeartbeatAction): void;
  onOpen(): void;
  zone?: string | undefined;
  now?: number;
}

/** The dialog's inside. */
export function HeartbeatDetails({
  heartbeat,
  offline,
  onAction,
  onOpen,
  zone,
  now = Date.now(),
}: HeartbeatDetailsProps) {
  const [label, tone] = badge(heartbeat);
  const paused = heartbeat.status === 'paused';
  const next =
    !paused && heartbeat.nextAt ? ` · ${t('Next {time}', { time: whenLabel(heartbeat.nextAt, zone, now) })}` : '';
  return (
    <>
      <DialogHeader>
        <span className={cn('w-fit rounded-full px-2 py-0.5 font-medium text-caption-1', tone)}>{label}</span>
        <DialogTitle className="text-body leading-snug">{t('Morning review')}</DialogTitle>
        <DialogDescription>
          {heartbeat.when}
          {next}
        </DialogDescription>
      </DialogHeader>
      <p className="text-muted-foreground text-subheadline">
        {t(
          'Checks the HEARTBEAT.md list and only bothers you when it finds something; does not run while the list is empty.',
        )}
      </p>
      {heartbeat.lastRunAt && (
        <div className="flex gap-2.5 text-subheadline">
          <span className="mt-1.5 size-2 shrink-0 rounded-full bg-success" />
          <span className="min-w-0 flex-1">
            <span className="block">{t('Last run')}</span>
            {heartbeat.lastResult && (
              <span className="line-clamp-2 text-caption-1 text-muted-foreground">{heartbeat.lastResult}</span>
            )}
          </span>
          <span className="shrink-0 text-caption-1 text-muted-foreground">
            {whenLabel(heartbeat.lastRunAt, zone, now)}
          </span>
        </div>
      )}
      <Button variant="ghost" size="sm" className="w-fit text-muted-foreground" onClick={onOpen}>
        <MessageSquare />
        {t('Open main chat')}
      </Button>
      <DialogFooter className="m-0 flex-row gap-2 rounded-none border-0 bg-transparent p-0 sm:justify-stretch">
        <Button
          variant="secondary"
          className="flex-1 rounded-full"
          disabled={heartbeat.running || offline}
          onClick={() => onAction('runNow')}
        >
          {t('Run now')}
        </Button>
        <Button
          variant="secondary"
          className="flex-1 rounded-full"
          disabled={offline}
          onClick={() => onAction(paused ? 'resume' : 'pause')}
        >
          {paused ? t('Resume') : t('Pause')}
        </Button>
      </DialogFooter>
    </>
  );
}
