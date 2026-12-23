// A delegated browser task's card shows only the result: what was asked, where the task stands and the way into the
// browser. What it found (its findings, what is unfinished, the page it ended on) and its picture are not on the card;
// the agent's reply says what was found.
import type { ChatItem, TaskReport } from '@mose/protocol';
import { describe, expect, it } from 'vitest';
import { renderMessages, step, user } from './helpers.tsx';

const report: TaskReport = {
  taskId: 'task-1',
  kind: 'browser',
  status: 'paused',
  findings: [
    { id: 'f1', fact: 'The flight costs 420 EUR', url: 'https://air.test/flights' },
    { id: 'f2', fact: 'Baggage is extra', url: 'https://air.test/bags' },
    { id: 'f3', fact: 'Seats from 12 EUR', url: 'https://air.test/seats' },
    { id: 'f4', fact: 'Check-in opens 24 h before', url: 'https://air.test/checkin' },
  ],
  needsUser: 'Sign in to see member prices',
  unfinished: 'Did not compare return dates',
  finalUrl: 'https://air.test/final',
};

const items: ChatItem[] = [
  user('u1', 'Find a flight to Lisbon'),
  step('t1', 'browser_task', { presentation: { title: 'Browser task', report } }),
  step('t1.1', 'browser_navigate', {
    presentation: {
      title: 'Open page',
      status: 'done',
      url: 'https://air.test/',
      thumbnail: 'data:image/png;base64,AAAA',
    },
  }),
];

describe('a browser task card', () => {
  it('shows the ask, the status and the preview entry, nothing of what the task found', () => {
    const html = renderMessages(undefined, items);
    expect(html).toContain('Find a flight to Lisbon');
    expect(html).toContain('Browser · Paused');
    expect(html).toContain('Open preview');
    for (const text of [
      'The flight costs 420 EUR',
      'Findings',
      'more finding',
      'Sign in to see member prices',
      'Did not compare return dates',
      'Ended on',
      'air.test/final',
      '<img',
    ])
      expect(html).not.toContain(text);
  });
});
