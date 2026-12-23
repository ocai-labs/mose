import { MAX_TITLE, type Topic } from '@mose/protocol';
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
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { cleanTitle } from '@/lib/chat/topics.ts';
import { useServices } from '@/lib/connection/context.ts';
import { t } from '@/lib/i18n.ts';

/** The topic a dialog was last opened for: it keeps showing while the dialog fades out (topic is undefined by then). */
function useLastTopic(topic: Topic | undefined): Topic | undefined {
  const [last, setLast] = useState(topic);
  if (topic && topic !== last) setLast(topic);
  return topic ?? last;
}

/** Rename: the title in a field (at most MAX_TITLE), saved with Enter or Save. */
export function RenameDialog({ topic, onClose }: { topic: Topic | undefined; onClose(): void }) {
  const shown = useLastTopic(topic);
  return (
    <Dialog open={topic !== undefined} onOpenChange={open => !open && onClose()}>
      <DialogContent className="sm:max-w-sm">
        {/* Keyed, so the field starts from the title each time it opens. */}
        {shown && <RenameForm key={shown.id} topic={shown} onClose={onClose} />}
      </DialogContent>
    </Dialog>
  );
}

function RenameForm({ topic, onClose }: { topic: Topic; onClose(): void }) {
  const { session } = useServices();
  const [title, setTitle] = useState(topic.title);
  const cleaned = cleanTitle(title);
  return (
    <form
      className="grid gap-4"
      onSubmit={event => {
        event.preventDefault();
        if (!cleaned) return;
        if (cleaned === topic.title || session.updateTopic(topic.id, { title: cleaned })) onClose();
      }}
    >
      <DialogHeader>
        <DialogTitle>{t('Rename side chat')}</DialogTitle>
      </DialogHeader>
      <Input
        autoFocus
        value={title}
        maxLength={MAX_TITLE}
        aria-label={t('Title')}
        onChange={event => setTitle(event.target.value)}
        onFocus={event => event.currentTarget.select()}
      />
      <DialogFooter>
        <Button type="button" variant="outline" onClick={onClose}>
          {t('Cancel')}
        </Button>
        <Button type="submit" disabled={!cleaned}>
          {t('Save')}
        </Button>
      </DialogFooter>
    </form>
  );
}

/** Delete asks first: the topic and its history go for good. */
export function DeleteDialog({ topic, onClose }: { topic: Topic | undefined; onClose(): void }) {
  const { session } = useServices();
  const shown = useLastTopic(topic);
  return (
    <AlertDialog open={topic !== undefined} onOpenChange={open => !open && onClose()}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{t('Delete side chat?')}</AlertDialogTitle>
          <AlertDialogDescription>
            {t('“{title}” and its history will be deleted. This cannot be undone.', { title: shown?.title ?? '' })}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{t('Cancel')}</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            onClick={() => {
              if (topic) session.deleteTopic(topic.id);
              onClose();
            }}
          >
            {t('Delete')}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
