import { cva } from 'class-variance-authority';
import type { ComponentProps } from 'react';
import { cn } from '@/lib/utils';

/**
 * The reading column inside a page. Always pass it through cn() with any extra classes, so tailwind-merge drops the
 * width's max-w when compact replaces it.
 */
export const pageColumn = cva('mx-auto w-full', {
  variants: {
    width: { narrow: 'max-w-2xl', medium: 'max-w-3xl', wide: 'max-w-5xl' },
    compact: { true: 'max-w-none px-4', false: 'px-6' },
  },
  defaultVariants: { width: 'narrow', compact: false },
});

interface PageFrameProps extends Omit<ComponentProps<'section'>, 'aria-label'> {
  label: string;
  /** Beside the open browser: a column of the split's width (Main sets it) instead of the whole main area. */
  compact: boolean;
}

/** The outer box of the page in the main area; what goes inside is up to the page. */
export function PageFrame({ label, compact, className, children, ...props }: PageFrameProps) {
  return (
    <section
      aria-label={label}
      {...props}
      className={cn(
        'flex min-h-0 min-w-0 flex-col bg-background',
        compact ? 'w-(--split-side-width) shrink-0 border-r group-data-folded/split:hidden max-md:hidden' : 'flex-1',
        className,
      )}
    >
      {children}
    </section>
  );
}
