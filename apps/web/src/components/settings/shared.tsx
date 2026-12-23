import { ChevronLeft } from 'lucide-react';
import type { ReactNode } from 'react';
import { LoadError } from '@/components/load-error.tsx';
import { NotConnected } from '@/components/not-connected.tsx';
import { Button } from '@/components/ui/button';
import { Field, FieldContent, FieldDescription, FieldLabel, FieldTitle } from '@/components/ui/field';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Spinner } from '@/components/ui/spinner';
import { t } from '@/lib/i18n.ts';
import { cn } from '@/lib/utils';

/** A settings page's title over its cards; a page's own sub-page (one item, an Add form) has a back button before it. */
export function SettingsPageHeader({ title, onBack }: { title: ReactNode; onBack?: (() => void) | undefined }) {
  return (
    <div className="flex min-w-0 items-center gap-2 px-6 pt-5 pr-14 pb-4">
      {onBack && (
        <Button
          variant="secondary"
          size="icon-sm"
          className="-ml-1 shrink-0 rounded-full"
          aria-label={t('Back')}
          onClick={onBack}
        >
          <ChevronLeft />
        </Button>
      )}
      <h2 className="min-w-0 truncate font-semibold text-title-3">{title}</h2>
    </div>
  );
}

/** A settings page's scrolling body, under its header. */
export function SettingsPageBody({ children }: { children: ReactNode }) {
  return (
    <ScrollArea className="min-h-0 flex-1">
      <div className="px-6 pb-6">{children}</div>
    </ScrollArea>
  );
}

/**
 * A settings page or card before its data: NotConnected when the host has not built it, the reason with Retry when it
 * could not be read, else a spinner.
 */
export function SettingsPending({
  unavailable,
  error,
  onRetry,
}: {
  unavailable?: boolean | undefined;
  error?: string | undefined;
  onRetry(): void;
}) {
  if (unavailable) return <NotConnected />;
  if (error) return <LoadError reason={error} onRetry={onRetry} />;
  return (
    <div className="flex justify-center py-10">
      <Spinner />
    </div>
  );
}

/** A settings card: a rounded grey block on the dialog. */
export function SettingsCard({ className, children }: { className?: string; children: ReactNode }) {
  return <div className={cn('rounded-2xl bg-muted px-4 py-3.5 dark:bg-white/7', className)}>{children}</div>;
}

export function SettingsHeading({ children }: { children: ReactNode }) {
  return <h3 className="mt-6 mb-2 px-1 font-medium text-muted-foreground text-subheadline first:mt-0">{children}</h3>;
}

interface RowProps {
  label: ReactNode;
  note?: ReactNode;
  /** Leads the row in a column of its own, so the label and note line up with each other. */
  icon?: ReactNode;
  /** The id of the row's form control, so the label points at it. */
  htmlFor?: string;
  children?: ReactNode;
}

/** A settings row: label and note on the left, control or value on the right. */
export function Row({ label, note, icon, htmlFor, children }: RowProps) {
  return (
    <Field
      orientation="horizontal"
      className="min-h-11 gap-3 not-first:border-foreground/8 not-first:border-t py-1.5 has-[>[data-slot=field-content]]:items-center"
    >
      {icon && <span className="flex shrink-0 text-muted-foreground [&_svg]:size-4.5">{icon}</span>}
      <FieldContent className="min-w-0 gap-0 leading-5">
        {htmlFor ? (
          <FieldLabel htmlFor={htmlFor} className="w-full font-normal leading-5">
            {label}
          </FieldLabel>
        ) : (
          <FieldTitle className="w-full font-normal">{label}</FieldTitle>
        )}
        {note && (
          <FieldDescription className="text-caption-1 group-has-data-horizontal/field:text-wrap">
            {note}
          </FieldDescription>
        )}
      </FieldContent>
      {children}
    </Field>
  );
}
