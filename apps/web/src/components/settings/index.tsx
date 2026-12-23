import {
  Code,
  Cpu,
  Gauge,
  Globe,
  KeyRound,
  type LucideIcon,
  MonitorSmartphone,
  Plug,
  Settings,
  UserRound,
} from 'lucide-react';
import { type ComponentType, useEffect, useState } from 'react';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { t } from '@/lib/i18n.ts';
import { cn } from '@/lib/utils';
import { AccountPage } from './account.tsx';
import { AiServices } from './ai-services.tsx';
import { BrowserSettings } from './browser.tsx';
import { Connectors } from './connectors.tsx';
import { Developer } from './developer.tsx';
import { Devices } from './devices.tsx';
import { General } from './general.tsx';
import { Passwords } from './passwords.tsx';
import { SettingsPageBody, SettingsPageHeader } from './shared.tsx';
import { Usage } from './usage.tsx';

export type SettingsPage =
  | 'general'
  | 'services'
  | 'usage'
  | 'passwords'
  | 'connectors'
  | 'browser'
  | 'devices'
  | 'developer'
  | 'account';
/** ownHeader: the page has sub-pages with their own titles, so it renders its header and body itself. */
const pages: { id: SettingsPage; label: string; icon: LucideIcon; content: ComponentType; ownHeader?: true }[] = [
  { id: 'general', label: t('General'), icon: Settings, content: General },
  { id: 'services', label: t('AI services'), icon: Cpu, content: AiServices, ownHeader: true },
  { id: 'usage', label: t('Usage'), icon: Gauge, content: Usage },
  { id: 'passwords', label: t('Passwords'), icon: KeyRound, content: Passwords, ownHeader: true },
  { id: 'connectors', label: t('Connectors'), icon: Plug, content: Connectors },
  { id: 'browser', label: t('Browser'), icon: Globe, content: BrowserSettings },
  { id: 'devices', label: t('Devices'), icon: MonitorSmartphone, content: Devices },
  { id: 'developer', label: t('Developer'), icon: Code, content: Developer },
  { id: 'account', label: t('Account'), icon: UserRound, content: AccountPage },
];

/** Settings: a page list on the left, rounded cards on the right; phones get the page list as a row on top. */
export function SettingsDialog({
  open,
  page: requested,
  onOpenChange,
}: {
  open: boolean;
  /** The page to show on opening; otherwise the last one. */
  page?: SettingsPage | undefined;
  onOpenChange(open: boolean): void;
}) {
  const [page, setPage] = useState<SettingsPage>('general');
  // Counts picks in the page list, so picking the open page again starts it over (Passwords' sub-pages).
  const [visit, setVisit] = useState(0);
  useEffect(() => {
    if (open && requested) setPage(requested);
  }, [open, requested]);
  const current = pages.find(entry => entry.id === page)!;
  const Content = current.content;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex h-[min(680px,90svh)] flex-col gap-0 overflow-hidden rounded-3xl p-0 sm:max-w-4xl sm:flex-row">
        <nav
          aria-label={t('Settings')}
          className="flex shrink-0 flex-col gap-1 border-foreground/8 p-3 max-sm:border-b sm:w-60 sm:border-r sm:p-4"
        >
          <DialogTitle className="px-2 pt-1 pb-3 font-semibold text-title-3 max-sm:hidden">{t('Settings')}</DialogTitle>
          <div className="flex gap-1 max-sm:overflow-x-auto sm:flex-col">
            {pages.map(({ id, label, icon: Icon }) => (
              <button
                type="button"
                key={id}
                aria-current={page === id ? 'page' : undefined}
                onClick={() => {
                  setPage(id);
                  setVisit(count => count + 1);
                }}
                className={cn(
                  'flex h-10 shrink-0 items-center gap-3 rounded-xl px-3 text-left hover:bg-accent [&_svg]:size-4.5',
                  page === id && 'bg-accent font-medium',
                )}
              >
                <Icon />
                {label}
              </button>
            ))}
          </div>
        </nav>
        <section className="flex min-h-0 min-w-0 flex-1 flex-col">
          {current.ownHeader ? (
            // Picking it in the list again goes back to its top.
            <Content key={visit} />
          ) : (
            <>
              <SettingsPageHeader title={current.label} />
              <SettingsPageBody>
                <Content />
              </SettingsPageBody>
            </>
          )}
          <DialogDescription className="sr-only">
            {t('AI services, usage, passwords, connectors, the browser, devices, developer tools and your account.')}
          </DialogDescription>
        </section>
      </DialogContent>
    </Dialog>
  );
}
