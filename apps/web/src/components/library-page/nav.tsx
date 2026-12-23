import { AudioLines, File, FileText, Film, Folder, Folders, ImageIcon, type LucideIcon, Search, X } from 'lucide-react';
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '@/components/ui/input-group';
import {
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
} from '@/components/ui/sidebar';
import { usePage } from '@/hooks/use-page.ts';
import { useUploadCategories } from '@/hooks/use-uploads.ts';
import { t } from '@/lib/i18n.ts';
import type { LibrarySection } from '@/lib/navigation.ts';

/**
 * The Library's navigation in Side: a search box across the Library, the Files group (Documents, then Folders and Other
 * files) and the Media group (Images, Videos, Audio), System files at the bottom. A category other than Documents is
 * listed once it holds an upload, and while it is the open one. `onPicked` closes the phone's sheet.
 */
export function LibraryNav({ onPicked }: { onPicked?: (() => void) | undefined }) {
  const { page, section, query, openSection, setQuery } = usePage();
  // Searching, no section is current: Main shows the results across all of them.
  const current = page === 'library' && !query ? section : undefined;
  // A category appears once something is in it; while it is the open section it stays, to show that it is empty.
  const present = useUploadCategories();
  const shown = (section: LibrarySection) =>
    present.has(section as Exclude<LibrarySection, 'files'>) || (page === 'library' && section === current);
  const row = (section: LibrarySection, icon: LucideIcon, label: string) =>
    shown(section) && (
      <NavRow key={section} icon={icon} label={label} active={current === section} onClick={() => pick(section)} />
    );
  const media = [
    row('images', ImageIcon, t('Images')),
    row('videos', Film, t('Videos')),
    row('audio', AudioLines, t('Audio')),
  ];
  const pick = (next: LibrarySection) => {
    onPicked?.();
    openSection(next);
  };

  return (
    <nav aria-label={t('Library navigation')} className="flex min-h-0 flex-1 flex-col">
      <SidebarHeader className="px-3 pt-3 pb-1.5">
        <InputGroup className="h-9 rounded-full border-border bg-secondary/80 dark:bg-secondary/80">
          <InputGroupAddon className="pl-3">
            <Search />
          </InputGroupAddon>
          <InputGroupInput
            value={query}
            onChange={event => setQuery(event.target.value)}
            onKeyDown={event => {
              if (event.key === 'Escape') setQuery('');
            }}
            placeholder={t('Search')}
            aria-label={t('Search the Library')}
            className="text-body md:text-body"
          />
          {query && (
            <InputGroupAddon align="inline-end" className="pr-1.5">
              <InputGroupButton
                size="icon-xs"
                className="rounded-full"
                aria-label={t('Clear search')}
                onClick={() => setQuery('')}
              >
                <X />
              </InputGroupButton>
            </InputGroupAddon>
          )}
        </InputGroup>
      </SidebarHeader>
      <SidebarContent className="gap-1.5 px-3">
        <SidebarGroup className="p-0">
          <SidebarGroupLabel className="h-9 px-2.5 font-medium text-muted-foreground text-subheadline">
            {t('Files')}
          </SidebarGroupLabel>
          <SidebarMenu className="gap-px">
            <NavRow
              icon={FileText}
              label={t('Documents')}
              active={current === 'documents'}
              onClick={() => pick('documents')}
            />
            {row('folders', Folders, t('Folders'))}
            {row('other', File, t('Other files'))}
          </SidebarMenu>
        </SidebarGroup>
        {media.some(Boolean) && (
          <SidebarGroup className="p-0">
            <SidebarGroupLabel className="h-9 px-2.5 font-medium text-muted-foreground text-subheadline">
              {t('Media')}
            </SidebarGroupLabel>
            <SidebarMenu className="gap-px">{media}</SidebarMenu>
          </SidebarGroup>
        )}
      </SidebarContent>
      <SidebarFooter className="px-3 pb-3">
        <SidebarMenu>
          <NavRow icon={Folder} label={t('System files')} active={current === 'files'} onClick={() => pick('files')} />
        </SidebarMenu>
      </SidebarFooter>
    </nav>
  );
}

interface NavRowProps {
  icon: LucideIcon;
  label: string;
  active: boolean;
  onClick(): void;
}

/** A row: 36 px, round corners, an 18 px icon that is quiet until the row is the current one. */
function NavRow({ icon: Icon, label, active, onClick }: NavRowProps) {
  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        isActive={active}
        aria-current={active ? 'page' : undefined}
        onClick={onClick}
        className="h-9 gap-2 rounded-xl px-2 text-body hover:bg-foreground/4 data-active:bg-foreground/6 data-active:font-normal [&_svg]:size-4.5 [&_svg]:text-muted-foreground data-active:[&_svg]:text-foreground"
      >
        <Icon />
        <span>{label}</span>
      </SidebarMenuButton>
    </SidebarMenuItem>
  );
}
