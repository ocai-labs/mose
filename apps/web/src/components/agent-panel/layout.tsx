import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

/*
 * One line for the whole panel: the tab bar's mx-4, repeated as the content's px-4 (index.tsx). Headings, hints and a
 * row's icon and text start on it; a row's hover fill reaches 8px past it.
 */

/** A section: its heading, then rows 1px apart. */
export const PANEL_SECTION = 'flex flex-col gap-px';

/** For a list row (Item size="xs") in the panel: 8px padding and 10px corners, the icon on the first line. */
export const PANEL_ROW = '-mx-2 w-auto items-start rounded-[10px] border-0 p-2';

/** A row that opens something: the hover fill, its text on the left. */
export const PANEL_BUTTON_ROW = 'text-left hover:bg-sidebar-accent';

/** A row's icon: a 40px square on the card color, the icon in the text color. */
export const PANEL_ICON =
  "size-10 rounded-[10px] bg-card text-foreground group-has-data-[slot=item-description]/item:translate-y-0 [&_svg:not([class*='size-'])]:size-[18px]";

/** A row's lines, 2px apart. */
export const PANEL_TEXT = 'min-w-0 gap-0.5 group-data-[size=xs]/item:gap-0.5';

/*
 * A panel row's lines: the title 14/20 medium, the line under it 13/18, a time 12/16. Item size="xs" sets
 * its own sizes and line heights (shadcn), so these replace them.
 */
export const PANEL_TITLE = 'text-subheadline/5';
export const PANEL_NOTE = 'group-data-[size=xs]/item:text-footnote/4.5';
export const PANEL_TIME = 'group-data-[size=xs]/item:text-caption-1/4';

/** A section's heading, 8px above its first row: "Today", "Reminders". */
export function PanelHeading({ children, className }: { children: ReactNode; className?: string }) {
  return <h3 className={cn('flex items-center gap-2 pb-[7px] font-medium text-body', className)}>{children}</h3>;
}

/** A section's empty state: one short line on the panel's edge. */
export function EmptyHint({ children }: { children: ReactNode }) {
  return <p className="py-1 text-muted-foreground text-subheadline">{children}</p>;
}
