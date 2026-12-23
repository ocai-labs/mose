import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

/** The title over a group of list rows, e.g. "Today" or "Reminders". Anything before the text (a dot, an icon) goes in children. */
export function SectionHeading({ children, className }: { children: ReactNode; className?: string }) {
  return <h3 className={cn('flex items-center gap-2 px-2 pt-1 pb-1 font-medium text-body', className)}>{children}</h3>;
}
