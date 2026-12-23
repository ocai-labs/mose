import { Eye, EyeOff } from 'lucide-react';
import { type ComponentProps, useState } from 'react';
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '@/components/ui/input-group';
import { t } from '@/lib/i18n.ts';
import { cn } from '@/lib/utils';

/**
 * A password field for a site's sign-in, with Show / Hide. autoComplete new-password keeps the viewer's browser from
 * filling in the user's own saved passwords; the value is only ever the caller's state.
 */
export function PasswordInput({ className, disabled, ...props }: Omit<ComponentProps<'input'>, 'type'>) {
  const [shown, setShown] = useState(false);
  return (
    <InputGroup className={cn('h-9 rounded-full bg-background', className)} data-disabled={disabled || undefined}>
      <InputGroupInput
        type={shown ? 'text' : 'password'}
        autoComplete="new-password"
        spellCheck={false}
        autoCapitalize="off"
        disabled={disabled}
        className="ps-4"
        {...props}
      />
      <InputGroupAddon align="inline-end">
        <InputGroupButton
          size="icon-xs"
          className="rounded-full"
          aria-label={shown ? t('Hide password') : t('Show password')}
          aria-pressed={shown}
          disabled={disabled}
          onClick={() => setShown(value => !value)}
        >
          {shown ? <EyeOff /> : <Eye />}
        </InputGroupButton>
      </InputGroupAddon>
    </InputGroup>
  );
}
