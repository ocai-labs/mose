// PROACTIVE_PREFERENCES.md and HEARTBEAT.md: the sections, the When
// windows in English and Chinese, the 07:00–21:30 default, quiet hours and the next allowed time in the user's zone
// across both DST changes, the day's first window (the morning review's time), and the checklist's items.
import { describe, expect, it, vi } from 'vitest';
import { HEARTBEAT_TEMPLATE, heartbeatItems, loadHeartbeat } from '../../src/review/heartbeat.ts';
import {
  DEFAULT_WINDOW,
  firstWindowStart,
  isQuiet,
  loadProactivePreferences,
  nextAllowed,
  PROACTIVE_TEMPLATE,
  parseDays,
  parseProactivePreferences,
  parseWhenSection,
  proactivePromptBlock,
  windowsFor,
} from '../../src/review/preferences.ts';

const LA = 'America/Los_Angeles';
const when = (...lines: string[]) => parseWhenSection(lines);
const prefsWith = (whenText: string) => parseProactivePreferences(`# P\n\n## When\n${whenText}\n`);
const at = (iso: string) => Date.parse(iso);
const iso = (ms: number | undefined) => (ms === undefined ? undefined : new Date(ms).toISOString());

describe('PROACTIVE_PREFERENCES.md', () => {
  it('reads the four sections (English headings), ignoring comments; the template is the default window', () => {
    const template = parseProactivePreferences(PROACTIVE_TEMPLATE);
    expect(DEFAULT_WINDOW).toEqual({ start: 7 * 60, end: 21 * 60 + 30 });
    expect(template).toMatchObject({
      tellMe: '',
      neverTell: '',
      windows: [DEFAULT_WINDOW],
      offDays: [],
      defaulted: false,
      problems: [],
    });
    expect(template.how).toContain('lead with the conclusion');
    const custom = parseProactivePreferences(`# PROACTIVE_PREFERENCES
## Tell me about
- Price drops on watched items
<!-- - This line is a comment -->
## Never tell me about
- Sports results
## When
- 8:00-22:00
## How
One sentence`);
    expect(custom).toMatchObject({
      tellMe: '- Price drops on watched items',
      neverTell: '- Sports results',
      how: 'One sentence',
      windows: [{ start: 480, end: 1320 }],
      defaulted: false,
    });
  });

  it('parses time ranges in many spellings, several per line or per section', () => {
    expect(when('- 09:00–21:30').windows).toEqual([{ start: 540, end: 1290 }]);
    expect(when('9:00-21:30').windows).toEqual([{ start: 540, end: 1290 }]);
    expect(when('07:30 ~ 12:00, 13:30 to 22:00').windows).toEqual([
      { start: 450, end: 720 },
      { start: 810, end: 1320 },
    ]);
    expect(when('- 8:00—12:00', '* 14:00 until 18:00').windows).toEqual([
      { start: 480, end: 720 },
      { start: 840, end: 1080 },
    ]);
    expect(when('Messages may arrive from 09:00 to 21:30 local time.').windows).toEqual([{ start: 540, end: 1290 }]);
    expect(when('00:00-24:00').windows).toEqual([{ start: 0, end: 1440 }]);
    // Past midnight; ending at 00:00 means midnight.
    expect(when('20:00-02:00').windows).toEqual([{ start: 1200, end: 120 }]);
    expect(when('18:00-00:00').windows).toEqual([{ start: 1080, end: 1440 }]);
  });

  it('reads optional weekdays and quiet days', () => {
    expect(parseDays('Weekdays')).toEqual([1, 2, 3, 4, 5]);
    expect(parseDays('Saturday Sunday')).toEqual([6, 7]);
    expect(parseDays('Monday to Friday')).toEqual([1, 2, 3, 4, 5]);
    expect(parseDays('Friday-Monday')).toEqual([1, 5, 6, 7]);
    expect(parseDays('Monday, Wednesday, Friday')).toEqual([1, 3, 5]);
    expect(parseDays('Tuesday and Thursdays')).toEqual([2, 4]);
    expect(parseDays('this month')).toBeUndefined();
    const prefs = when('- 09:00–21:30', '- Weekend 10:00–23:00', '- Wednesday off');
    expect(prefs).toMatchObject({
      windows: [
        { start: 540, end: 1290 },
        { start: 600, end: 1380, days: [6, 7] },
      ],
      offDays: [3],
      defaulted: false,
    });
    expect(windowsFor(prefs, 3)).toEqual([]);
    // Monday 2026-10-19 22:00 PDT is quiet; Saturday 22:00 is not; Wednesday is quiet all day.
    expect(isQuiet(at('2026-10-20T05:00:00Z'), prefs, LA)).toBe(true);
    expect(isQuiet(at('2026-10-25T05:00:00Z'), prefs, LA)).toBe(false);
    expect(isQuiet(at('2026-10-21T19:00:00Z'), prefs, LA)).toBe(true);
    // From Tuesday night the next window is Thursday 09:00.
    expect(iso(nextAllowed(at('2026-10-21T05:00:00Z'), prefs, LA))).toBe('2026-10-22T16:00:00.000Z');
    // Only day-specific lines: unnamed days keep the default window.
    expect(isQuiet(at('2026-10-19T17:00:00Z'), when('Weekend 12:00-20:00'), LA)).toBe(false);
  });

  it('reads When lines and headings written in Chinese', () => {
    const prefs = parseProactivePreferences(
      '## 想听的\n- 降价\n## 不要提\n- 体育\n## 什么时候\n- 工作日 8点-22点\n- 周末 10点半到23点\n- 周三免打扰\n## 格式\n一句话',
    );
    expect(prefs).toMatchObject({
      tellMe: '- 降价',
      neverTell: '- 体育',
      how: '一句话',
      windows: [
        { start: 480, end: 1320, days: [1, 2, 3, 4, 5] },
        { start: 630, end: 1380, days: [6, 7] },
      ],
      offDays: [3],
      defaulted: false,
      problems: [],
    });
    expect(when('周一至周五 9：30-18：00').windows).toEqual([{ start: 570, end: 1080, days: [1, 2, 3, 4, 5] }]);
    expect(parseDays('星期一、三')).toEqual([1, 3]);
  });

  it('falls back to 07:00–21:30 and says why when nothing can be read', () => {
    for (const prefs of [
      when(),
      when('Any time'),
      when('25:00-26:00'),
      when('Every day off'),
      prefsWith('09:00-09:00'),
      parseProactivePreferences('# P\n## Tell me about\n- x\n'),
    ]) {
      expect(prefs.windows).toEqual([DEFAULT_WINDOW]);
      expect(prefs.defaulted).toBe(true);
      expect(prefs.problems.length).toBeGreaterThan(0);
    }
    expect(when('25:00-26:00', '10:00-20:00')).toMatchObject({
      windows: [{ start: 600, end: 1200 }],
      defaulted: false,
      problems: ['Invalid time window: 25:00-26:00'],
    });
    expect(when('Around 9:3 start').problems).toEqual([
      expect.stringContaining('Unrecognized time window'),
      expect.stringContaining('default 07:00–21:30'),
    ]);
  });

  it('loads from a store, defaults without one, and logs each distinct problem once', () => {
    const log = vi.fn();
    expect(loadProactivePreferences(undefined, log).windows).toEqual([DEFAULT_WINDOW]);
    let text = '## When\n- unreadable\n';
    const store = {
      read: (path: string) => {
        expect(path).toBe('PROACTIVE_PREFERENCES.md');
        return text;
      },
    };
    loadProactivePreferences(store, log);
    loadProactivePreferences(store, log);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]![0]).toContain('using default 07:00–21:30');
    text = '## When\n- 10:00-20:00\n';
    expect(loadProactivePreferences(store, log).windows).toEqual([{ start: 600, end: 1200 }]);
    expect(log).toHaveBeenCalledTimes(1);
    const broken = {
      read: () => {
        throw new Error('boom');
      },
    };
    expect(loadProactivePreferences(broken, log).defaulted).toBe(true);
    expect(log).toHaveBeenLastCalledWith(expect.stringContaining('Could not read'));
  });
});

describe('quiet hours in the user zone', () => {
  const prefs = when('09:00-21:30');

  it('is quiet outside the window and finds the next window start, across midnight', () => {
    expect(isQuiet(at('2026-10-19T16:00:00Z'), prefs, LA)).toBe(false); // 09:00 PDT
    expect(isQuiet(at('2026-10-19T15:59:00Z'), prefs, LA)).toBe(true);
    expect(isQuiet(at('2026-10-20T04:29:00Z'), prefs, LA)).toBe(false); // 21:29
    expect(isQuiet(at('2026-10-20T04:30:00Z'), prefs, LA)).toBe(true); // 21:30
    expect(nextAllowed(at('2026-10-19T20:00:00Z'), prefs, LA)).toBe(at('2026-10-19T20:00:00Z'));
    expect(iso(nextAllowed(at('2026-10-20T05:00:00Z'), prefs, LA))).toBe('2026-10-20T16:00:00.000Z'); // 22:00 → 09:00
    expect(iso(nextAllowed(at('2026-10-20T10:00:00Z'), prefs, LA))).toBe('2026-10-20T16:00:00.000Z'); // 03:00 → 09:00
    expect(iso(nextAllowed(at('2026-10-19T23:00:00Z'), prefs, 'Asia/Shanghai'))).toBe('2026-10-20T01:00:00.000Z');
  });

  it('handles windows past midnight', () => {
    const night = when('20:00-02:00');
    expect(isQuiet(at('2026-10-20T08:30:00Z'), night, LA)).toBe(false); // 01:30 next day
    expect(isQuiet(at('2026-10-20T09:30:00Z'), night, LA)).toBe(true); // 02:30
    expect(isQuiet(at('2026-10-20T03:30:00Z'), night, LA)).toBe(false); // 20:30
    expect(iso(nextAllowed(at('2026-10-20T10:00:00Z'), night, LA))).toBe('2026-10-21T03:00:00.000Z'); // 03:00 → 20:00
  });

  it('keeps local wall time across both DST changes in America/Los_Angeles', () => {
    // Nov 1 2026: 01:00–02:00 repeats; 09:00 is 17:00Z (PST) instead of 16:00Z.
    expect(iso(nextAllowed(at('2026-11-01T06:00:00Z'), prefs, LA))).toBe('2026-11-01T17:00:00.000Z');
    expect(isQuiet(at('2026-11-01T16:30:00Z'), prefs, LA)).toBe(true); // 08:30 PST
    expect(isQuiet(at('2026-11-02T05:00:00Z'), prefs, LA)).toBe(false); // 21:00 PST
    // Mar 8 2026: 02:00–03:00 does not exist; 09:00 is 16:00Z (PDT).
    expect(iso(nextAllowed(at('2026-03-08T07:00:00Z'), prefs, LA))).toBe('2026-03-08T16:00:00.000Z');
    // A window starting in the skipped hour opens at 03:00 PDT.
    const early = when('02:30-05:00');
    expect(iso(nextAllowed(at('2026-03-08T08:00:00Z'), early, LA))).toBe('2026-03-08T10:00:00.000Z');
    expect(isQuiet(at('2026-03-08T10:00:00Z'), early, LA)).toBe(false);
  });

  it("finds a day's first window start (the morning review's time), across DST, and none on a day off", () => {
    const morning = parseProactivePreferences(PROACTIVE_TEMPLATE);
    expect(iso(firstWindowStart('2026-10-19', morning, LA))).toBe('2026-10-19T14:00:00.000Z'); // 07:00 PDT
    expect(iso(firstWindowStart('2026-11-01', morning, LA))).toBe('2026-11-01T15:00:00.000Z'); // 07:00 PST
    expect(iso(firstWindowStart('2026-03-08', morning, LA))).toBe('2026-03-08T14:00:00.000Z'); // 07:00 PDT
    expect(iso(firstWindowStart('2026-03-08', when('02:30-05:00'), LA))).toBe('2026-03-08T10:00:00.000Z');
    expect(iso(firstWindowStart('2026-10-19', when('18:00-21:00', '07:30-09:00'), LA))).toBe(
      '2026-10-19T14:30:00.000Z',
    );
    expect(iso(firstWindowStart('2026-10-20', when('20:00-02:00'), LA))).toBe('2026-10-21T03:00:00.000Z');
    expect(firstWindowStart('2026-10-21', when('07:00-21:00', 'Wednesday off'), LA)).toBeUndefined();
    expect(iso(firstWindowStart('2026-10-20', morning, 'Asia/Shanghai'))).toBe('2026-10-19T23:00:00.000Z');
  });
});

describe('preferences in the prompt', () => {
  it('lists Tell / Never / How, and is empty when none is written', () => {
    const block = proactivePromptBlock(
      parseProactivePreferences(
        '## Tell me about\n- price drops\n- deliveries\n## Never tell me about\n- stocks\n## How\nOne sentence',
      ),
    );
    expect(block).toContain('Tell me about: price drops; deliveries');
    expect(block).toContain('Never tell me about: stocks');
    expect(block).toContain('Format: One sentence');
    expect(proactivePromptBlock(parseProactivePreferences('## When\n- 9:00-21:00'))).toBe('');
  });
});

describe('HEARTBEAT.md', () => {
  it('has no active items in the template; items are lines outside comments, headings and quotes', () => {
    expect(heartbeatItems(HEARTBEAT_TEMPLATE)).toEqual([]);
    expect(heartbeatItems('')).toEqual([]);
    expect(
      heartbeatItems(
        '# HEARTBEAT\n> Description\n\n- Check blog\n* [ ] Check /work/todo.txt\n1. Check delivery\n---\n<!-- - In comment -->\n## Weekly\nStandalone line\n',
      ),
    ).toEqual(['Check blog', 'Check /work/todo.txt', 'Check delivery', 'Standalone line']);
  });

  it('loads from a store; a read that fails gives no items', () => {
    expect(loadHeartbeat({ read: () => '- Check blog\n' })).toEqual(['Check blog']);
    expect(loadHeartbeat(undefined)).toEqual([]);
    const log = vi.fn();
    expect(
      loadHeartbeat(
        {
          read: () => {
            throw new Error('boom');
          },
        },
        log,
      ),
    ).toEqual([]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('Could not read HEARTBEAT.md'));
  });
});
