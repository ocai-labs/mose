// The schedule tools with a fake scheduler and no model: a new schedule belongs to the turn's conversation, only a turn
// the user started with their own words creates, updates or cancels one, a scheduled run touches only its
// own, list defaults to this conversation, results carry the human facts and the cost, the scheduler's own refusals
// reach the model, and run_report works only in a run.
import { describe, expect, it } from 'vitest';
import type { TurnOrigin } from '../../src/chat/host-turn.ts';
import type { ScheduleControl, ScheduleInput } from '../../src/schedules/runs.ts';
import { ONCE_COST, SCHEDULE_COST, scheduleTools } from '../../src/schedules/tools.ts';
import type { Schedule } from '../../src/schedules/types.ts';
import { Redactor } from '../../src/shared/redact.ts';
import { type HostTool, ToolError, type TurnScope } from '../../src/tools/host-tool.ts';
import { NOW, schedule, ZONE } from './helpers/schedules.ts';

class ScheduleError extends Error {}

/** A turn: the user's (with their words, unless `texts` says otherwise), or the host's with `origin`. */
function scope(
  conversation: string,
  origin?: TurnOrigin,
  texts: string[] = origin ? [] : ['Remind me at 9'],
): TurnScope {
  return {
    conversation,
    turnId: 'turn-1',
    startedBy: origin ? 'host' : 'user',
    ...(origin ? { origin } : {}),
    userTexts: () => texts,
    signal: new AbortController().signal,
    userSignal: () => new AbortController().signal,
    heldByUserMessage: () => false,
    current: () => true,
    markBrowserUsed: () => {},
    browserUsed: false,
    cards: { start: () => {}, finish: () => {} },
    redactor: new Redactor([]),
  };
}

const RUN: TurnOrigin = { kind: 'schedule', scheduleId: 's1', runId: 'r1' };

function setup() {
  const schedules = new Map<string, Schedule>([
    ['s1', schedule({ nextAt: '2026-12-07T17:15:00Z' })],
    ['s2', schedule({ id: 's2', conversation: 'main', kind: 'reminder', title: 'Water', message: 'Drink' })],
    ['s3', schedule({ id: 's3', status: 'cancelled', updatedAt: '2026-11-01T00:00:00Z' })],
  ]);
  const created: { input: ScheduleInput; conversation: string }[] = [];
  const updates: { id: string; patch: unknown }[] = [];
  const scheduler: ScheduleControl = {
    create: (input, conversation) => {
      if (input.when.everyMinutes !== undefined && input.when.everyMinutes < 15)
        throw new ScheduleError('The interval must be at least 15 minutes');
      created.push({ input, conversation });
      const s = schedule({
        id: 'new',
        conversation,
        kind: input.kind,
        title: input.title,
        nextAt: '2026-12-08T01:00:00Z',
      });
      schedules.set(s.id, s);
      return s;
    },
    update: (id, patch) => {
      updates.push({ id, patch });
      const s = { ...schedules.get(id)!, ...(patch.status ? { status: patch.status } : {}) };
      schedules.set(id, s);
      return s;
    },
    cancel: id => {
      const s = { ...schedules.get(id)!, status: 'cancelled' as const };
      schedules.set(id, s);
      return s;
    },
    get: id => schedules.get(id),
    list: conversation => [...schedules.values()].filter(s => !conversation || s.conversation === conversation),
    recordResult: () => {},
  };
  const reports: unknown[][] = [];
  const tools = new Map(
    scheduleTools({
      scheduler: () => scheduler,
      runs: {
        report: (turnId, status, summary, runId) => {
          reports.push([turnId, status, summary, runId]);
          return turnId === 'turn-1' ? undefined : 'not a run';
        },
      },
      describe: {
        when: when => (when.type === 'interval' ? `every ${when.minutes} minutes` : when.type),
        ends: s => (s.maxRuns ? `after ${s.maxRuns} runs` : 'until cancelled'),
        runsPerDay: when => (when.type === 'interval' ? 1440 / when.minutes : when.type === 'once' ? 0 : 1),
      },
      zone: () => ZONE,
      now: () => NOW,
    }).map(tool => [tool.name, tool] as const),
  );
  const call = async (name: string, input: unknown, turn: TurnScope) => {
    const outcome = await (tools.get(name) as HostTool).execute(input, { callId: 'c1', scope: turn });
    return JSON.parse(outcome.content.map(part => (part.type === 'text' ? part.text : '')).join(''));
  };
  return { tools, call, created, updates, reports, schedules };
}

describe('schedule_create', () => {
  it("belongs to the turn's conversation and returns the facts and the cost", async () => {
    const h = setup();
    const result = await h.call(
      'schedule_create',
      {
        kind: 'task',
        title: 'Price',
        prompt: 'Check it',
        when: { everyMinutes: 30, at: undefined },
        maxRuns: undefined,
      },
      scope('topic-7'),
    );
    expect(h.created).toEqual([
      {
        input: { kind: 'task', title: 'Price', prompt: 'Check it', when: { everyMinutes: 30 } },
        conversation: 'topic-7',
      },
    ]);
    expect(result).toMatchObject({
      created: true,
      scheduleId: 'new',
      conversation: 'topic-7',
      when: 'every 15 minutes',
      ends: 'until cancelled',
      nextRunLocal: '2026-12-07 17:00',
      runsPerDay: 96,
      cost: SCHEDULE_COST,
    });
    expect(SCHEDULE_COST).toBe('A reminder costs nothing; each task run is one model turn on your API key.');
  });

  it('is refused in a scheduled run', async () => {
    const h = setup();
    await expect(
      h.call(
        'schedule_create',
        { kind: 'reminder', title: 'x', message: 'y', when: { at: '2026-12-08 09:00' } },
        scope('topic-1', RUN),
      ),
    ).rejects.toThrow(/refused in a scheduled run/);
    // Not even when the user wrote into the run (or a hand-back after it carries its origin).
    const joined: TurnScope = { ...scope('topic-1', RUN, ['Also remind me at 9']), startedBy: 'user' };
    await expect(
      h.call(
        'schedule_create',
        { kind: 'reminder', title: 'x', message: 'y', when: { at: '2026-12-08 09:00' } },
        joined,
      ),
    ).rejects.toThrow(/refused in a scheduled run/);
    expect(h.created).toEqual([]);
  });

  it("is refused in any turn without the user's own words: the review, a hand-back, a user turn with none", async () => {
    const h = setup();
    const input = { kind: 'reminder', title: 'x', message: 'y', when: { at: '2026-12-08 09:00' } };
    await expect(h.call('schedule_create', input, scope('main', { kind: 'review' }))).rejects.toThrow(
      /only a turn the user started/,
    );
    await expect(h.call('schedule_create', input, scope('main', undefined, []))).rejects.toThrow(
      /only a turn the user started/,
    );
    expect(h.created).toEqual([]);
  });

  it('is refused in a review or a scheduled run the user wrote into: they are asked to say it in a new message', async () => {
    const h = setup();
    const input = { kind: 'reminder', title: 'x', message: 'y', when: { at: '2026-12-08 09:00' } };
    for (const startedAs of [{ kind: 'review' } as const, RUN]) {
      const joined: TurnScope = { ...scope('main', undefined, ['ok']), startedAs };
      await expect(h.call('schedule_create', input, joined)).rejects.toThrow(/say it again in a new message/);
    }
    expect(h.created).toEqual([]);
  });

  it("passes the scheduler's own refusal to the model", async () => {
    const h = setup();
    const input = { kind: 'task', title: 'x', prompt: 'y', when: { everyMinutes: 5 } };
    await expect(h.call('schedule_create', input, scope('main'))).rejects.toThrow(ToolError);
    await expect(h.call('schedule_create', input, scope('main'))).rejects.toThrow(/at least 15 minutes/);
  });
});

describe('schedule_list', () => {
  it('lists this conversation by default and every one with all; long-ended ones are left out', async () => {
    const h = setup();
    const here = await h.call('schedule_list', {}, scope('topic-1'));
    expect(here.schedules.map((s: { scheduleId: string }) => s.scheduleId)).toEqual(['s1']);
    const all = await h.call('schedule_list', { all: true }, scope('topic-1'));
    expect(all.schedules.map((s: { scheduleId: string }) => s.scheduleId)).toEqual(['s1', 's2']);
    expect(all.schedules[1]).toMatchObject({ kind: 'reminder', message: 'Drink', cost: SCHEDULE_COST });
    expect(all.schedules[1].runsPerDay).toBeUndefined();
  });

  it('gives a task that runs once its own cost and no rate', async () => {
    const h = setup();
    h.schedules.set('s4', schedule({ id: 's4', when: { type: 'once', at: '2026-12-08 09:00' } }));
    const { schedules } = await h.call('schedule_list', {}, scope('topic-1'));
    const once = schedules.find((s: { scheduleId: string }) => s.scheduleId === 's4');
    expect(once.cost).toBe(ONCE_COST);
    expect(once.runsPerDay).toBeUndefined();
  });
});

describe('schedule_update and schedule_cancel', () => {
  it('change any schedule from a user turn', async () => {
    const h = setup();
    expect(await h.call('schedule_update', { scheduleId: 's2', status: 'paused' }, scope('topic-1'))).toMatchObject({
      updated: true,
      status: 'paused',
      nextRunLocal: null,
    });
    expect(h.updates).toEqual([{ id: 's2', patch: { status: 'paused' } }]);
    expect(await h.call('schedule_cancel', { scheduleId: 's1' }, scope('main'))).toMatchObject({
      cancelled: true,
      status: 'cancelled',
    });
  });

  it('touch only its own schedule from a scheduled run', async () => {
    const h = setup();
    await expect(h.call('schedule_update', { scheduleId: 's2', title: 'x' }, scope('topic-1', RUN))).rejects.toThrow(
      /only change its own/,
    );
    await expect(h.call('schedule_cancel', { scheduleId: 's2' }, scope('topic-1', RUN))).rejects.toThrow(
      /only change its own/,
    );
    expect(await h.call('schedule_cancel', { scheduleId: 's1' }, scope('topic-1', RUN))).toMatchObject({
      cancelled: true,
    });
  });

  it('a review the user wrote into changes no schedule; a run they wrote into still only its own', async () => {
    const h = setup();
    const review: TurnScope = { ...scope('main', undefined, ['ok']), startedAs: { kind: 'review' } };
    await expect(h.call('schedule_cancel', { scheduleId: 's1' }, review)).rejects.toThrow(/new message/);
    const run: TurnScope = { ...scope('topic-1', undefined, ['ok']), startedAs: RUN };
    await expect(h.call('schedule_cancel', { scheduleId: 's2' }, run)).rejects.toThrow(/only change its own/);
    expect(await h.call('schedule_update', { scheduleId: 's1', status: 'paused' }, run)).toMatchObject({
      updated: true,
    });
  });

  it("are refused outside a scheduled run in any turn without the user's own words", async () => {
    const h = setup();
    for (const turn of [scope('main', { kind: 'review' }), scope('main', undefined, [])]) {
      await expect(h.call('schedule_update', { scheduleId: 's1', status: 'paused' }, turn)).rejects.toThrow(
        /only a turn the user started/,
      );
      await expect(h.call('schedule_cancel', { scheduleId: 's1' }, turn)).rejects.toThrow(
        /only a turn the user started/,
      );
    }
    expect(h.updates).toEqual([]);
    expect(h.schedules.get('s1')?.status).toBe('active');
  });

  it('refuse an unknown id', async () => {
    const h = setup();
    await expect(h.call('schedule_cancel', { scheduleId: 'nope' }, scope('main'))).rejects.toThrow(/No schedule/);
  });
});

describe('run_report', () => {
  it('is refused outside a scheduled run', async () => {
    const h = setup();
    await expect(h.call('run_report', { status: 'done' }, scope('topic-1'))).rejects.toThrow(/not one/);
    await expect(h.call('run_report', { status: 'done' }, scope('main', { kind: 'review' }))).rejects.toThrow(
      /not one/,
    );
    expect(h.reports).toEqual([]);
  });

  it('sets the status of the run', async () => {
    const h = setup();
    expect(await h.call('run_report', { status: 'no_change', summary: 'Still $12' }, scope('topic-1', RUN))).toEqual({
      reported: 'no_change',
      note: expect.stringMatching(/not be kept/),
    });
    // With the run's id: a later turn that carries the run's origin (a hand-back) reports into the same run.
    expect(h.reports).toEqual([['turn-1', 'no_change', 'Still $12', 'r1']]);
  });
});
