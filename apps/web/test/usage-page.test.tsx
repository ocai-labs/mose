// Settings → Usage by use: the table's lines (each use, then its service · model lines; speech input as audio and
// utterances; Unclassified only when there is some), how it renders, and the connection passing byUse through.
import type { UsageByUse, UsageState } from '@mose/protocol';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { UsageByUseTable } from '@/components/settings/usage.tsx';
import { Session } from '@/lib/connection/session.ts';
import { formatDuration, serviceLabel, usageLines } from '@/lib/usage.ts';
import { type FakeSocket, fakeTransport, settle } from './helpers.tsx';

const totals = (input: number, output: number, turns = 1) => ({ input, cached: 0, output, reasoning: 0, turns });
const none = totals(0, 0, 0);

function window(scale: number, unclassified = none): UsageByUse {
  return {
    chat: {
      ...totals(1000 * scale, 200 * scale),
      models: [
        { ...totals(900 * scale, 150 * scale), service: 'chatgpt', preset: 'chatgpt', model: 'gpt-6.2' },
        { ...totals(100 * scale, 50 * scale), service: 's-gone', model: 'deepseek-chat' },
      ],
    },
    browser: { ...none, models: [] },
    background: {
      ...totals(300 * scale, 0),
      models: [{ ...totals(300 * scale, 0), service: 's-7f3a', preset: 'gateway', model: 'openai/gpt-5-mini' }],
    },
    unclassified,
    stt: {
      ms: 135_000 * scale,
      count: 3 * scale,
      models: [
        { service: 'chatgpt', preset: 'chatgpt', model: 'chatgpt-dictation', ms: 135_000 * scale, count: 3 * scale },
      ],
    },
  };
}

const byUse: NonNullable<UsageState['byUse']> = { last5h: window(1), today: window(2), last7d: window(10) };

describe('usage by use', () => {
  it('words audio length and names a service by its preset, or as removed', () => {
    expect(formatDuration(950)).toBe('1 s');
    expect(formatDuration(135_000)).toBe('2 min 15 s');
    expect(formatDuration(3_900_000)).toBe('1 h 5 min');
    expect(serviceLabel({ service: 'chatgpt', preset: 'chatgpt' })).toBe('ChatGPT');
    expect(serviceLabel({ service: 's-7f3a', preset: 'gateway' })).toBe('Vercel AI Gateway');
    expect(serviceLabel({ service: 's-gone' })).toBe('Removed service');
    expect(serviceLabel({})).toBeUndefined();
  });

  it('lists each use, then its service · model lines, and no Unclassified line without any', () => {
    const lines = usageLines(byUse);
    expect(lines.map(line => [line.kind, line.label])).toEqual([
      ['use', 'Chat'],
      ['model', 'ChatGPT · gpt-6.2'],
      ['model', 'Removed service · deepseek-chat'],
      ['use', 'Browser'],
      ['use', 'Background'],
      ['model', 'Vercel AI Gateway · openai/gpt-5-mini'],
      ['use', 'Speech input'],
      ['model', 'ChatGPT · chatgpt-dictation'],
    ]);
    // Tokens are input and output; a use with none shows a dash.
    expect(lines[0]!.values).toEqual({ last5h: '1.2K', today: '2.4K', last7d: '12K' });
    expect(lines[3]!.values).toEqual({ last5h: '—', today: '—', last7d: '—' });
    expect(lines[6]!.values).toEqual({
      last5h: '2 min 15 s · 3×',
      today: '4 min 30 s · 6×',
      last7d: '22 min 30 s · 30×',
    });
  });

  it('shows a model only in the windows it was used in, and Unclassified when old rows remain', () => {
    const recent = { ...window(1), chat: { ...totals(10, 0), models: [] } };
    const lines = usageLines({ last5h: recent, today: recent, last7d: window(1, totals(500, 20)) });
    expect(lines.find(line => line.label === 'ChatGPT · gpt-6.2')?.values).toEqual({
      last5h: '—',
      today: '—',
      last7d: '1.05K',
    });
    expect(lines.at(-1)).toMatchObject({ key: 'unclassified', label: 'Unclassified', values: { last7d: '520' } });
  });

  it('renders the table, with the note only beside an Unclassified line', () => {
    const html = renderToStaticMarkup(<UsageByUseTable byUse={byUse} />);
    for (const text of [
      'By use',
      '5 hours',
      'Today',
      '7 days',
      'Chat',
      'Background',
      'Speech input',
      'ChatGPT · gpt-6.2',
    ])
      expect(html).toContain(text);
    expect(html).not.toContain('Unclassified');
    const old = { ...byUse, last7d: window(10, totals(40, 2)) };
    expect(renderToStaticMarkup(<UsageByUseTable byUse={old} />)).toContain('Unclassified: recorded before');
  });

  it('passes the host’s byUse through, and leaves it out when an older host sends none', async () => {
    const { transport, sockets } = fakeTransport();
    const session = new Session(transport);
    session.start();
    await settle();
    const socket = sockets[0]! as FakeSocket;
    socket.open();
    const tokens = { last5h: none, today: none, last7d: none };
    const ask = () => {
      const answer = session.domains.settings.usage();
      return { answer, requestId: (socket.sent.at(-1) as { requestId: string }).requestId };
    };
    const first = ask();
    socket.receive({ t: 'usage', requestId: first.requestId, tokens, byUse });
    await expect(first.answer).resolves.toEqual({ tokens, byUse });
    const second = ask();
    socket.receive({ t: 'usage', requestId: second.requestId, tokens });
    await expect(second.answer).resolves.toEqual({ tokens });
  });
});
