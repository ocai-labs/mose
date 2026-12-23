// A schedule's runs with fakes and no model: a reminder posts in its conversation (no turn) and leaves a note for the
// next turn (one per schedule); a task's run starts a host turn in its conversation unless a skip rule holds (the user
// is active there, the previous run still goes, no model, the conversation is gone, it is busy), each skip saying why
// (what the user wrote before the schedule was made or changed does not count as active);
// when the turn ends its status comes from run_report, a no_change run is not kept (no header, no checkpoint), a
// failure is failed and a stop done, the whole report (never a placeholder) is what the next run compares with, and a
// restart ends the runs it cut off, re-marking only headers that exist.
import type { ChatItem, RunStatus } from '@mose/protocol';
import { describe, expect, it } from 'vitest';
import type { HostTurnRequest, HostTurnResult, HostTurnStart } from '../../src/chat/host-turn.ts';
import { RETRY_MS, type RunTarget, type ScheduleControl, ScheduleRuns } from '../../src/schedules/runs.ts';
import type { RunFinished, Schedule, ScheduleRun } from '../../src/schedules/types.ts';
import { memoryRepo, NOW, schedule } from './helpers/schedules.ts';
import { deferred } from './helpers/scripted-model.ts';

interface Started {
  req: HostTurnRequest;
  turnId: string;
  finish(result: Partial<HostTurnResult>): Promise<HostTurnResult>;
}

/** userActive: the user is talking there whatever `since` is; wroteAt: they wrote then (it counts after `since`). */
function target(options: { userActive?: boolean; wroteAt?: string; refuse?: 'busy' | 'noModel' | 'closed' } = {}) {
  const posted: ChatItem[] = [];
  const notes: string[] = [];
  const noteKeys: (string | undefined)[] = [];
  const started: Started[] = [];
  const conversation: RunTarget = {
    userActive: since => options.userActive ?? (options.wroteAt !== undefined && Date.parse(options.wroteAt) > since),
    post: item => void posted.push(item),
    hostNote: (text, key) => {
      notes.push(text);
      noteKeys.push(key);
    },
    startHost: (req): HostTurnStart => {
      if (options.refuse) return { refused: options.refuse };
      const turnId = `turn-${started.length + 1}`;
      const done = deferred<HostTurnResult>();
      started.push({
        req,
        turnId,
        finish: async patch => {
          const result: HostTurnResult = {
            turnId,
            outcome: 'completed',
            answer: 'The price is $12.',
            userJoined: false,
            dropped: false,
            ...patch,
          };
          // As the conversation does: keep() decides at the end, before done resolves.
          if (patch.dropped === undefined) result.dropped = req.keep ? !req.keep(result) : false;
          done.resolve(result);
          await Promise.resolve();
          await Promise.resolve();
          return result;
        },
      });
      return { turnId, done: done.promise };
    },
  };
  return { conversation, posted, notes, noteKeys, started };
}

function setup(
  options: {
    userActive?: boolean;
    wroteAt?: string;
    refuse?: 'busy' | 'noModel' | 'closed';
    model?: boolean;
    runs?: ScheduleRun[];
    /** Item ids the conversation's history has. */
    items?: string[];
  } = {},
) {
  const t = target(options);
  const repo = memoryRepo(options.runs);
  const results: { runId: string; status: RunStatus; result?: string; report?: string }[] = [];
  const schedules = new Map<string, Schedule>([['s1', schedule()]]);
  const scheduler: ScheduleControl = {
    create: () => {
      throw new Error('unused');
    },
    update: () => {
      throw new Error('unused');
    },
    cancel: () => {
      throw new Error('unused');
    },
    get: id => schedules.get(id),
    list: () => [...schedules.values()],
    recordResult: (runId, status, result, report) => {
      results.push({
        runId,
        status,
        ...(result === undefined ? {} : { result }),
        ...(report === undefined ? {} : { report }),
      });
      repo.endRun(runId, { status, ...(result === undefined ? {} : { result }), endedAt: new Date(NOW).toISOString() });
    },
  };
  const checkpoints: string[] = [];
  const finished: RunFinished[] = [];
  const conversations = new Map<string, RunTarget>([['topic-1', t.conversation]]);
  const runs = new ScheduleRuns({
    conversation: id => conversations.get(id),
    hasItem: (conversation, itemId) => conversation === 'topic-1' && (options.items ?? []).includes(itemId),
    scheduler: () => scheduler,
    repo,
    hasModel: () => options.model ?? true,
    runFinished: r => void finished.push(r),
    checkpointSoon: id => void checkpoints.push(id),
    now: () => NOW,
    log: () => {},
  });
  /** Records the run as the scheduler does, then fires it. */
  const fire = (s: Schedule, run: { n?: number; late?: boolean; manual?: boolean; slot?: number } = {}) => {
    const n = run.n ?? 1;
    const id = `run-${s.id}-${n}`;
    repo.addRun({
      id,
      scheduleId: s.id,
      conversation: s.conversation,
      at: new Date(NOW).toISOString(),
      slot: new Date(run.slot ?? NOW).toISOString(),
      n,
      manual: run.manual ?? false,
      late: run.late ?? false,
    });
    return {
      id,
      result: runs.fire(s, { n, slot: run.slot ?? NOW, late: run.late ?? false, manual: run.manual ?? false }, id),
    };
  };
  return { ...t, repo, results, runs, fire, checkpoints, finished, conversations, schedules };
}

describe('a reminder', () => {
  it('posts in its conversation, notes it for the next turn (keyed by the schedule) and ends sent, with no turn', () => {
    const h = setup();
    const s = schedule({ kind: 'reminder', title: 'Water', message: 'Drink a glass of water' });
    const { id, result } = h.fire(s);
    expect(result).toEqual({ ended: { status: 'sent' } });
    expect(h.started).toEqual([]);
    expect(h.posted).toEqual([
      {
        id: `reminder-${id}`,
        kind: 'reminder',
        scheduleId: 's1',
        title: 'Water',
        text: 'Drink a glass of water',
        at: new Date(NOW).toISOString(),
      },
    ]);
    expect(h.notes).toEqual(['[Reminder delivered] Water: Drink a glass of water — do not repeat it']);
    expect(h.noteKeys).toEqual(['s1']);
    expect(h.finished).toMatchObject([{ kind: 'reminder', status: 'sent', kept: true, runId: id }]);
  });

  it('is never skipped for the user or a busy conversation, and marks a late one with the slot it was due at', () => {
    const h = setup({ userActive: true, refuse: 'busy', model: false });
    const s = schedule({ kind: 'reminder', title: 'Water', message: 'Drink water' });
    const slot = NOW - 3 * 3_600_000;
    const { result } = h.fire(s, { late: true, slot });
    expect(result).toEqual({ ended: { status: 'sent' } });
    expect(h.posted[0]).toMatchObject({ kind: 'reminder', late: true, slot: new Date(slot).toISOString() });
    expect(h.posted[0]).not.toHaveProperty('note');
    expect(h.notes[0]).toContain('the host was offline at 06:00');
  });
});

describe('a task run is skipped', () => {
  it('while the user is active in its conversation, and tries again in 5 minutes', () => {
    const h = setup({ userActive: true });
    expect(h.fire(schedule()).result).toEqual({
      skipped: expect.stringMatching(/active/),
      retryAt: NOW + RETRY_MS,
      why: 'busy',
    });
    expect(h.started).toEqual([]);
  });

  it('only for what the user wrote after the schedule was made or last changed (the message that asked for it is not)', () => {
    // Made at 16:00, changed at 16:58 (an older row without editedAt goes by createdAt); it is 17:00.
    const s = schedule({ editedAt: '2026-12-07T16:58:00Z' });
    expect(setup({ wroteAt: '2026-12-07T16:57:59Z' }).fire(s).result).toEqual({ started: true });
    expect(setup({ wroteAt: '2026-12-07T16:59:00Z' }).fire(s).result).toMatchObject({
      skipped: expect.stringMatching(/active/),
      why: 'busy',
    });
    expect(setup({ wroteAt: '2026-12-07T15:59:00Z' }).fire(schedule()).result).toEqual({ started: true });
    expect(setup({ wroteAt: '2026-12-07T16:01:00Z' }).fire(schedule()).result).toMatchObject({ why: 'busy' });
  });

  it('but not when the user asked for it with Run now', () => {
    const h = setup({ userActive: true });
    expect(h.fire(schedule(), { manual: true }).result).toEqual({ started: true });
  });

  it('while its previous run still goes, until that run ends', async () => {
    const h = setup();
    expect(h.fire(schedule(), { n: 1 }).result).toEqual({ started: true });
    expect(h.runs.isRunning('s1')).toBe(true);
    expect(h.fire(schedule(), { n: 2 }).result).toEqual({
      skipped: expect.stringMatching(/previous run/),
      retryAt: NOW + RETRY_MS,
      why: 'running',
    });
    await h.started[0]!.finish({});
    expect(h.runs.isRunning('s1')).toBe(false);
    expect(h.fire(schedule(), { n: 3 }).result).toEqual({ started: true });
  });

  it('without a model, or when its conversation is gone (the scheduler picks the retry)', () => {
    expect(setup({ model: false }).fire(schedule()).result).toEqual({
      skipped: 'No model is configured',
      why: 'noModel',
    });
    const h = setup();
    h.conversations.clear();
    expect(h.fire(schedule()).result).toEqual({ skipped: expect.stringMatching(/no longer exists/), why: 'gone' });
  });

  it('when its conversation refuses the turn: busy tries again in 5 minutes, closed and no model say why', () => {
    expect(setup({ refuse: 'busy' }).fire(schedule()).result).toEqual({
      skipped: expect.stringMatching(/busy/),
      retryAt: NOW + RETRY_MS,
      why: 'busy',
    });
    expect(setup({ refuse: 'closed' }).fire(schedule()).result).toEqual({ skipped: expect.any(String), why: 'busy' });
    expect(setup({ refuse: 'noModel' }).fire(schedule()).result).toEqual({
      skipped: 'No model is configured',
      why: 'noModel',
    });
  });
});

describe('a task run', () => {
  it('starts a host turn with the task, the run and the last kept report, under a run header', () => {
    // A skip row since, and a one-line display result, do not matter: the schedule keeps the whole report.
    const skipped: ScheduleRun = {
      id: 'skip',
      scheduleId: 's1',
      conversation: 'topic-1',
      at: '2026-12-07T16:45:00Z',
      slot: '2026-12-07T16:45:00Z',
      n: 5,
      manual: false,
      late: false,
      status: 'skipped',
      result: 'You are active in its conversation',
    };
    const report = `Still $12. ${'Details. '.repeat(100)}`;
    const h = setup({ runs: [skipped] });
    const s = schedule({
      runCount: 4,
      lastResult: 'Still $12.',
      lastReport: { n: 4, status: 'no_change', at: '2026-12-07T16:31:00Z', text: report },
    });
    const { id } = h.fire(s, { n: 5, late: true, slot: NOW - 3_600_000 });
    const req = h.started[0]!.req;
    expect(req.origin).toEqual({ kind: 'schedule', scheduleId: 's1', runId: id });
    expect(req.header).toEqual({
      id: `run-${id}`,
      kind: 'run',
      scheduleId: 's1',
      title: 'Domain price',
      turnId: '',
      at: new Date(NOW).toISOString(),
      n: 5,
      late: true,
    });
    expect(req.text).toContain('Scheduled run #5');
    expect(req.text).toContain('local time 2026-12-07 09:00; catch-up for 08:00');
    expect(req.text).toContain('Task: Check the price of example.com');
    // The input is English; the report is in the user's language.
    expect(req.text).toContain('in the language the user asked for this task in');
    expect(req.text).toContain(`Previous result (run #4, no_change, 08:31): ${report}`);
    expect(h.repo.list.find(r => r.id === id)?.turnId).toBe('turn-1');
  });

  it('ends done by default: result, header status, runFinished, checkpoint and unread mark', async () => {
    const h = setup();
    const { id } = h.fire(schedule());
    await h.started[0]!.finish({});
    expect(h.results).toEqual([
      { runId: id, status: 'done', result: 'The price is $12.', report: 'The price is $12.' },
    ]);
    // Posting the header is what lands it (once); nothing else marks the topic.
    expect(h.posted).toEqual([{ ...h.started[0]!.req.header, turnId: 'turn-1', status: 'done' }]);
    expect(h.finished).toMatchObject([{ runId: id, turnId: 'turn-1', kind: 'task', status: 'done', kept: true }]);
    expect(h.checkpoints).toEqual(['topic-1']);
  });

  it('keeps the whole report for the next run: the summary line and the answer, at most 2000 characters', async () => {
    const h = setup();
    h.fire(schedule());
    h.runs.report('turn-1', 'done', 'Price $12');
    const answer = `The price is $12. ${'More detail. '.repeat(300)}`;
    await h.started[0]!.finish({ answer });
    const [recorded] = h.results;
    expect(recorded?.result).toBe('Price $12');
    expect(recorded?.report?.startsWith('Price $12\n\nThe price is $12.')).toBe(true);
    expect(recorded?.report).toHaveLength(2000);
  });

  it('records no report for the next run when there was none to compare with', async () => {
    const h = setup();
    h.fire(schedule(), { n: 1 });
    await h.started[0]!.finish({ answer: '' });
    h.fire(schedule(), { n: 2 });
    await h.started[1]!.finish({ outcome: 'interrupted' });
    h.fire(schedule(), { n: 3 });
    await h.started[2]!.finish({ outcome: 'failed', detail: 'boom' });
    expect(h.results.map(r => [r.result, r.report])).toEqual([
      ['Finished without a report', undefined],
      ['Stopped before it finished', undefined],
      ['The run failed: boom', undefined],
    ]);
  });

  it('takes its status and summary from run_report', async () => {
    const h = setup();
    const { id } = h.fire(schedule());
    expect(h.runs.report('turn-1', 'needs_user', 'Needs a sign-in')).toBeUndefined();
    await h.started[0]!.finish({});
    expect(h.results).toEqual([
      { runId: id, status: 'needs_user', result: 'Needs a sign-in', report: 'Needs a sign-in\n\nThe price is $12.' },
    ]);
  });

  it('with no_change is not kept: no header update (so no unread mark) and no checkpoint', async () => {
    const h = setup();
    const { id } = h.fire(schedule());
    h.runs.report('turn-1', 'no_change', 'Still $12');
    const result = await h.started[0]!.finish({});
    expect(result.dropped).toBe(true);
    expect(h.results).toEqual([
      { runId: id, status: 'no_change', result: 'Still $12', report: 'Still $12\n\nThe price is $12.' },
    ]);
    expect(h.posted).toEqual([]);
    expect(h.checkpoints).toEqual([]);
    expect(h.finished).toMatchObject([{ status: 'no_change', kept: false }]);
  });

  it('with no_change that the user wrote into is kept, and done', async () => {
    const h = setup();
    h.fire(schedule());
    h.runs.report('turn-1', 'no_change');
    const result = await h.started[0]!.finish({ userJoined: true });
    expect(result.dropped).toBe(false);
    expect(h.results[0]?.status).toBe('done');
    expect(h.finished).toMatchObject([{ status: 'done', kept: true }]);
  });

  it('stopped while it still waited for its turn is a skip: not counted, kept or re-posted, no checkpoint', async () => {
    const h = setup();
    const { id } = h.fire(schedule());
    await h.started[0]!.finish({ outcome: 'interrupted', dropped: true, answer: '' });
    expect(h.results).toEqual([{ runId: id, status: 'skipped', result: 'Stopped before it started' }]);
    expect(h.posted).toEqual([]);
    expect(h.checkpoints).toEqual([]);
    expect(h.finished).toMatchObject([{ status: 'skipped', kept: false }]);
    expect(h.runs.isRunning('s1')).toBe(false);
  });

  it('that fails ends failed and one stopped ends done (both kept, even after a no_change report)', async () => {
    const h = setup();
    h.fire(schedule(), { n: 1 });
    h.runs.report('turn-1', 'no_change');
    await h.started[0]!.finish({ outcome: 'failed', detail: 'model error' });
    h.fire(schedule(), { n: 2 });
    await h.started[1]!.finish({ outcome: 'interrupted' });
    expect(h.results.map(r => [r.status, r.result])).toEqual([
      ['failed', 'The run failed: model error'],
      ['done', 'Stopped before it finished'],
    ]);
    expect(h.posted.map(item => (item.kind === 'run' ? item.status : undefined))).toEqual(['failed', 'done']);
    expect(h.finished.map(r => r.kept)).toEqual([true, true]);
  });
});

describe('run_report', () => {
  it('is an error outside a running schedule turn, and after the run ended', async () => {
    const h = setup();
    expect(h.runs.report('turn-x', 'done')).toMatch(/not one/);
    h.fire(schedule());
    await h.started[0]!.finish({});
    expect(h.runs.report('turn-1', 'done')).toMatch(/not one/);
  });

  it("works from a later turn that carries the run's origin while the run is open, and says when it ended", async () => {
    const h = setup();
    const { id } = h.fire(schedule());
    // A hand-back turn: a new turn id, the run's id from its origin.
    expect(h.runs.report('turn-handback', 'needs_user', 'Sign in needed', id)).toBeUndefined();
    await h.started[0]!.finish({});
    expect(h.results[0]).toMatchObject({ status: 'needs_user', result: 'Sign in needed' });
    expect(h.runs.report('turn-handback', 'done', undefined, id)).toMatch(/already ended/);
  });
});

describe('recoverOpenRuns', () => {
  it('ends the runs a restart cut off as failed and marks their headers', () => {
    const open: ScheduleRun = {
      id: 'r9',
      scheduleId: 's1',
      conversation: 'topic-1',
      turnId: 'turn-9',
      at: '2026-12-07T16:00:00Z',
      slot: '2026-12-07T16:00:00Z',
      n: 9,
      manual: false,
      late: false,
    };
    const ended: ScheduleRun = { ...open, id: 'r8', n: 8, status: 'done', result: 'ok' };
    const h = setup({ runs: [ended, open], items: ['run-r9'] });
    h.runs.recoverOpenRuns();
    expect(h.results).toEqual([{ runId: 'r9', status: 'failed', result: expect.stringMatching(/restarted/) }]);
    expect(h.posted).toEqual([
      {
        id: 'run-r9',
        kind: 'run',
        scheduleId: 's1',
        title: 'Domain price',
        turnId: 'turn-9',
        at: open.at,
        n: 9,
        status: 'failed',
      },
    ]);
    expect(h.repo.openRuns()).toEqual([]);
  });

  it('only ends the record of a run whose header never reached the history (its turn never started)', () => {
    const base = { scheduleId: 's1', conversation: 'topic-1', at: '2026-12-07T16:00:00Z', manual: false, late: false };
    const runs: ScheduleRun[] = [
      { ...base, id: 'r1', n: 1, slot: base.at, turnId: 'turn-1' },
      { ...base, id: 'r2', n: 2, slot: base.at },
    ];
    const h = setup({ runs });
    h.runs.recoverOpenRuns();
    expect(h.results.map(r => [r.runId, r.status])).toEqual([
      ['r1', 'failed'],
      ['r2', 'failed'],
    ]);
    expect(h.posted).toEqual([]);
    expect(h.finished.map(r => [r.runId, r.kept])).toEqual([
      ['r1', false],
      ['r2', false],
    ]);
    expect(h.repo.openRuns()).toEqual([]);
  });
});
