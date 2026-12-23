import type { ChatItem } from '@mose/protocol';
import { describe, expect, it } from 'vitest';
import { messageSeparators, messageTimeLabel } from '@/lib/chat/message-time.ts';

const said = (id: string, at: string): ChatItem => ({ id, kind: 'user', text: id, at });

describe('message dates', () => {
  it('inserts only first, calendar boundary and gaps over thirty minutes', () => {
    const list = [
      said('first', '2026-10-26T23:50:00Z'),
      said('midnight', '2026-10-27T00:00:00Z'),
      said('thirty', '2026-10-27T00:30:00Z'),
      said('later', '2026-10-27T01:01:00Z'),
    ];
    expect([...messageSeparators(list, 'UTC').keys()]).toEqual(['first', 'midnight', 'later']);
    expect([...messageSeparators(list, 'America/Los_Angeles').keys()]).toEqual(['first', 'later']);
  });

  it('skips steps and malformed times', () => {
    const step: ChatItem = { id: 's', kind: 'tool', tool: 'browser_click', done: true };
    expect(messageSeparators([said('bad', 'bad'), step]).size).toBe(0);
    expect(messageTimeLabel('2026-10-27T04:00:00Z', 'America/Los_Angeles', Date.parse('2026-10-27T06:00:00Z'))).toMatch(
      /^Today /,
    );
    expect(messageTimeLabel('2026-10-26T04:00:00Z', 'America/Los_Angeles', Date.parse('2026-10-27T06:00:00Z'))).toMatch(
      /^Yesterday /,
    );
  });
});
