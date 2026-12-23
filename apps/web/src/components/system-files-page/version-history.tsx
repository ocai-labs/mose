import type { MemoryCommit } from '@mose/protocol';
import { RotateCcw } from 'lucide-react';
import { useState } from 'react';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { whenLabel } from '@/lib/chat/schedule.ts';
import { t } from '@/lib/i18n.ts';

type Commit = MemoryCommit;

interface VersionHistoryProps {
  history: Commit[];
  /** False while the file is read-only or being edited: older versions are listed but cannot be restored. */
  canRestore: boolean;
  saving: boolean;
  onRestore(hash: string): void;
}

/** The file's commits, newest first; any older one can replace the file once the user confirms. */
export function VersionHistory({ history, ...rowProps }: VersionHistoryProps) {
  return (
    <section aria-label={t('Version history')} className="mt-4 rounded-xl border">
      <h2 className="border-b px-3 py-2 font-medium text-subheadline">{t('Version history')}</h2>
      <ul className="divide-y">
        {history.map((commit, index) => (
          <VersionRow key={commit.hash} commit={commit} current={index === 0} {...rowProps} />
        ))}
      </ul>
      <p className="border-t px-3 py-2 text-caption-1 text-muted-foreground">
        {t(
          'Restoring replaces this file with the selected version and records a new user edit. Other files stay unchanged.',
        )}
      </p>
    </section>
  );
}

function VersionRow({
  commit,
  current,
  canRestore,
  saving,
  onRestore,
}: Omit<VersionHistoryProps, 'history'> & { commit: Commit; current: boolean }) {
  const [asking, setAsking] = useState(false);

  let action = null;
  if (current) {
    action = <span className="text-caption-1 text-muted-foreground">{t('Current')}</span>;
  } else if (canRestore) {
    action = (
      <AlertDialog open={asking} onOpenChange={setAsking}>
        <AlertDialogTrigger render={<Button size="xs" variant="ghost" disabled={saving} />}>
          <RotateCcw />
          {t('Restore this version')}
        </AlertDialogTrigger>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('Restore this version?')}</AlertDialogTitle>
            <AlertDialogDescription>
              {t(
                'Restoring replaces this file with the selected version and records a new user edit. Other files stay unchanged.',
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('Cancel')}</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setAsking(false);
                onRestore(commit.hash);
              }}
            >
              {t('Restore')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    );
  }

  return (
    <li className="flex items-center gap-3 px-3 py-2 text-subheadline">
      <span className="w-28 shrink-0 text-caption-1 text-muted-foreground">{whenLabel(commit.date)}</span>
      <span className="min-w-0 flex-1 truncate" title={commit.message}>
        {commit.message.split('\n')[0]}
      </span>
      {action}
    </li>
  );
}
