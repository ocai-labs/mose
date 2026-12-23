// Where the host started a new context window draws nothing: the conversation reads on as one.
import type { ChatItem } from '@mose/protocol';
import { describe, expect, it } from 'vitest';
import { chatEntries } from '@/lib/chat/stream.ts';

const at = '2026-12-11T10:00:00.000Z';

describe('a new context window', () => {
  it('is no row of its own', () => {
    const items: ChatItem[] = [
      { id: 'u1', kind: 'user', text: 'Weather?', at },
      { id: 'w1', kind: 'window', at, summary: 'They asked about the weather.' },
      { id: 'u2', kind: 'user', text: 'And Sunday?', at },
    ] as ChatItem[];
    expect(chatEntries(items).map(entry => (entry.type === 'message' ? entry.item.id : entry.id))).toEqual([
      'u1',
      'u2',
    ]);
  });
});
