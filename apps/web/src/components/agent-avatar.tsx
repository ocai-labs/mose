import { Bot, Camera } from 'lucide-react';
import { useRef, useState } from 'react';
import { IMAGE_TYPES } from '@/lib/chat/images.ts';
import { useAppState, useServices } from '@/lib/connection/context.ts';
import { isUnavailable } from '@/lib/connection/domain.ts';
import { t } from '@/lib/i18n.ts';
import { Avatar, AvatarFallback, AvatarImage } from './ui/avatar';
import { Button } from './ui/button';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from './ui/dialog';

/** The agent's picture: the one the user picked (settings), else the bundled otter; a robot while it loads or fails. */
export function AgentAvatar({
  className = 'size-8',
  iconClassName = 'size-4',
}: {
  className?: string;
  iconClassName?: string;
}) {
  const agentName = useAppState(state => state.agentName);
  const avatar = useAppState(state => state.settings.state?.avatar);
  return (
    <Avatar className={className}>
      <AvatarImage src={avatar ?? '/avatar.jpg'} alt={agentName} />
      <AvatarFallback>
        <Bot className={iconClassName} />
      </AvatarFallback>
    </Avatar>
  );
}

/** Size of the square the picked image is cut to, and the file it may come from. */
const AVATAR_SIDE = 320;
const MAX_SOURCE_BYTES = 20 * 1024 * 1024;

/** The picked image, cut to its centre square, 320 px, as a JPEG data URL (well under the host's 2 MB). */
export async function prepareAvatar(file: File): Promise<string> {
  if (!IMAGE_TYPES.includes(file.type)) throw new Error(t('Choose a PNG, JPEG, WebP or GIF image'));
  if (file.size > MAX_SOURCE_BYTES) throw new Error(t('Choose an image under 20 MB'));
  const bitmap = await createImageBitmap(file).catch(() => {
    throw new Error(t('This image cannot be read'));
  });
  try {
    const canvas = document.createElement('canvas');
    canvas.width = AVATAR_SIDE;
    canvas.height = AVATAR_SIDE;
    const context = canvas.getContext('2d');
    if (!context) throw new Error(t('This browser cannot process images'));
    const side = Math.min(bitmap.width, bitmap.height);
    context.fillStyle = '#fff';
    context.fillRect(0, 0, AVATAR_SIDE, AVATAR_SIDE);
    context.drawImage(
      bitmap,
      (bitmap.width - side) / 2,
      (bitmap.height - side) / 2,
      side,
      side,
      0,
      0,
      AVATAR_SIDE,
      AVATAR_SIDE,
    );
    return canvas.toDataURL('image/jpeg', 0.9);
  } finally {
    bitmap.close();
  }
}

/** The panel's large avatar: click to pick an image, confirm it in a dialog, and the host keeps it (settings.avatar). */
export function AvatarEditor() {
  const { session } = useServices();
  const online = useAppState(state => state.link === 'open');
  const input = useRef<HTMLInputElement>(null);
  const [candidate, setCandidate] = useState<string>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const save = async () => {
    if (!candidate) return;
    setBusy(true);
    setError('');
    try {
      await session.domains.settings.set({ avatar: candidate });
      setCandidate(undefined);
    } catch (cause) {
      if (isUnavailable(cause)) setError(t('The host cannot keep an avatar yet.'));
      else setError(cause instanceof Error ? cause.message : t('Avatar not saved'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <button
        type="button"
        className="relative cursor-pointer rounded-full disabled:cursor-default"
        aria-label={t('Change assistant avatar')}
        title={t('Change assistant avatar')}
        disabled={!online || busy}
        onClick={() => input.current?.click()}
      >
        <AgentAvatar className="size-32" iconClassName="size-[58px]" />
        <span className="absolute -right-0.5 -bottom-0.5 grid size-8 place-items-center rounded-full border-3 border-background bg-secondary text-foreground">
          <Camera size={15} />
        </span>
      </button>
      <input
        ref={input}
        type="file"
        accept={IMAGE_TYPES.join(',')}
        hidden
        aria-label={t('Choose avatar image')}
        onChange={async event => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = '';
          if (!file) return;
          setError('');
          setBusy(true);
          try {
            setCandidate(await prepareAvatar(file));
          } catch (cause) {
            setError(cause instanceof Error ? cause.message : t('This image cannot be read'));
          } finally {
            setBusy(false);
          }
        }}
      />
      {error && !candidate && (
        <p className="text-destructive text-subheadline" role="alert">
          {error}
        </p>
      )}
      <Dialog
        open={Boolean(candidate)}
        onOpenChange={open => {
          if (!open && !busy) setCandidate(undefined);
        }}
      >
        <DialogContent>
          <DialogTitle>{t('Change assistant avatar')}</DialogTitle>
          <DialogDescription>{t('Once confirmed, the chat and the agent panel use this avatar.')}</DialogDescription>
          {candidate && (
            <img
              className="mx-auto my-2 size-36 rounded-full object-cover"
              src={candidate}
              alt={t('New avatar preview')}
            />
          )}
          {error && (
            <p className="text-destructive text-subheadline" role="alert">
              {error}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <Button variant="outline" disabled={busy} onClick={() => setCandidate(undefined)}>
              {t('Cancel')}
            </Button>
            <Button disabled={busy || !online} onClick={() => void save()}>
              {busy ? t('Saving…') : t('Confirm change')}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
