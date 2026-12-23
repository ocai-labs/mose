// A goal's category icon and status dot, shared by the list and the sheet.
import type { GoalCategory, GoalStatus } from '@mose/protocol';
import { Briefcase, HeartPulse, Laptop, type LucideIcon, Palette, SquareCheck, Users, Wallet } from 'lucide-react';
import { cn } from '@/lib/utils';

export const CATEGORY_ICONS: Record<GoalCategory, LucideIcon> = {
  health: HeartPulse,
  relationships: Users,
  finance: Wallet,
  career: Briefcase,
  interests: Palette,
  productivity: Laptop,
  other: SquareCheck,
};

const STATUS_COLORS: Record<GoalStatus, string> = {
  active: 'bg-success',
  paused: 'bg-warning',
  done: 'bg-primary',
  dropped: 'bg-muted-foreground',
};

export function GoalStatusDot({ status, className }: { status: GoalStatus; className?: string }) {
  return <span aria-hidden className={cn('size-2 shrink-0 rounded-full', STATUS_COLORS[status], className)} />;
}
