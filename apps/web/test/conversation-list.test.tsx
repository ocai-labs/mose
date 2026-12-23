import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ConversationList } from '@/components/shell/conversation-list.tsx';
import { SidebarProvider } from '@/components/ui/sidebar';
import { AppContext } from '@/lib/connection/context.ts';
import { Session } from '@/lib/connection/session.ts';
import { fakeTransport, topicOf } from './helpers.tsx';

function renderList(topics: ReturnType<typeof topicOf>[]) {
  const session = new Session(fakeTransport().transport);
  session.store.set(state => ({ ...state, link: 'open', topics }));
  return renderToStaticMarkup(
    <AppContext value={{ session }}>
      <SidebarProvider>
        <ConversationList onOpen={() => {}} onSearch={() => {}} />
      </SidebarProvider>
    </AppContext>,
  );
}

describe('the conversation list', () => {
  it('has the Search box with its shortcut at the top', () => {
    const html = renderList([]);
    expect(html).toContain('>Search</span>');
    expect(html).toContain('Ctrl K');
  });

  it('marks a topic that waits for the user apart from an unread one', () => {
    const html = renderList([
      topicOf('w', { waiting: true, unread: true, busy: true }),
      topicOf('u', { unread: true }),
      topicOf('b', { busy: true }),
    ]);
    expect(html.match(/aria-label="Needs you"/g)).toHaveLength(1);
    expect(html.match(/aria-label="Unread"/g)).toHaveLength(1);
    expect(html.match(/aria-label="Working"/g)).toHaveLength(1);
  });
});
