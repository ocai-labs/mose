// The rail marks unseen ideas: a dot on Ideas and its label saying how many are new, none while
// ideas are off.
import type { IdeasState } from '@mose/protocol';
import { Lightbulb } from 'lucide-react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { RailItem, railLabel } from '@/components/shell/rail.tsx';
import { SidebarMenu, SidebarProvider } from '@/components/ui/sidebar';
import { ideasBadge } from '@/lib/ideas.ts';

const state = (change: Partial<IdeasState>) => ({ enabled: true, newCount: 0, ...change }) as IdeasState;

describe('the rail', () => {
  it('counts new ideas only while ideas are on', () => {
    expect(ideasBadge(undefined)).toBe(0);
    expect(ideasBadge(state({ newCount: 3 }))).toBe(3);
    expect(ideasBadge(state({ enabled: false, newCount: 3 }))).toBe(0);
  });

  it('says how many new ideas wait in the Ideas label, and nothing on other pages', () => {
    expect(railLabel('ideas', 'Ideas', 0)).toBe('Ideas');
    expect(railLabel('ideas', 'Ideas', 1)).toBe('Ideas (1 new idea)');
    expect(railLabel('ideas', 'Ideas', 4)).toBe('Ideas (4 new ideas)');
    expect(railLabel('chat', 'Chat', 4)).toBe('Chat');
  });

  it('draws the dot only when asked', () => {
    const item = (dot: boolean) =>
      renderToStaticMarkup(
        <SidebarProvider>
          <SidebarMenu>
            <RailItem icon={Lightbulb} label="Ideas (2 new ideas)" dot={dot} onClick={() => {}} />
          </SidebarMenu>
        </SidebarProvider>,
      );
    expect(item(true)).toContain('aria-label="New content"');
    expect(item(true)).toContain('aria-label="Ideas (2 new ideas)"');
    expect(item(false)).not.toContain('New content');
  });
});
