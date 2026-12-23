// Pieces the AI services pages share: a service's icon, its name with how it is reached, and what it can do.
import type { Capability, ServicePreset } from '@mose/protocol';
import { Blocks, KeyRound, Monitor } from 'lucide-react';
import { CAPABILITY_LABELS } from '@/lib/services.ts';
import { cn } from '@/lib/utils';

type IconKind = 'account' | 'key' | 'local' | 'other';

/** The group a preset is listed under, as the icon draws it. */
export const presetKind = (preset: ServicePreset): IconKind => preset.group;

/** A small rounded square: ChatGPT's sign-in dark with GPT, a key service a key, this computer a screen. */
export function ServiceIcon({ kind }: { kind: IconKind }) {
  return (
    <span
      aria-hidden
      className={cn(
        'flex size-8 shrink-0 items-center justify-center rounded-[9px] [&_svg]:size-4',
        kind === 'account' && 'bg-foreground font-bold text-[11px] text-background',
        kind === 'key' && 'border border-foreground/10 bg-background text-foreground',
        kind === 'local' && 'bg-primary/10 text-primary',
        kind === 'other' && 'border border-foreground/10 bg-background text-muted-foreground',
      )}
    >
      {kind === 'account' ? 'GPT' : kind === 'key' ? <KeyRound /> : kind === 'local' ? <Monitor /> : <Blocks />}
    </span>
  );
}

/** What a service can do, as small pills. */
export function CapabilityChips({ can }: { can: readonly Capability[] }) {
  if (!can.length) return null;
  return (
    <span className="flex shrink-0 gap-1 max-sm:hidden">
      {can.map(capability => (
        <span key={capability} className="rounded-full bg-background px-2 py-0.5 text-caption-1">
          {CAPABILITY_LABELS[capability]}
        </span>
      ))}
    </span>
  );
}

/** "ChatGPT · sign-in": the name, then how it is reached, smaller. */
export function ServiceName({ label, kind }: { label: string; kind: string | undefined }) {
  return (
    <span className="block truncate">
      {label}
      {kind && <span className="text-caption-1 text-muted-foreground"> · {kind}</span>}
    </span>
  );
}

/** A row of a list card that opens something: icon, name and note, what is on the right, a chevron. */
export const listRow =
  'flex w-full min-h-13 items-center gap-3 px-4 py-2 text-left not-first:border-foreground/8 not-first:border-t hover:bg-foreground/4 focus-visible:bg-foreground/4 focus-visible:outline-none disabled:pointer-events-none disabled:opacity-60';
