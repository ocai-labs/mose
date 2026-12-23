// The right panel's state: Activity with the review's state, the takeovers and the agent's identity, each
// replaced whole by its message and kept as last heard while offline; agent.notify changes no state here.
import type { ActivityEntry, ServerMessage } from '@mose/protocol';
import { describe, expect, it } from 'vitest';
import { appReducer, INITIAL_STATE, linkChanged } from '@/lib/connection/app-state.ts';

const entry = (id: string, change: Partial<ActivityEntry> = {}): ActivityEntry => ({
  id,
  conversation: 'topic-1',
  kind: 'run',
  title: 'Interview questions',
  summary: 'Three new questions.',
  at: '2026-12-07T08:00:00.000Z',
  status: 'done',
  kept: true,
  review: 'pending',
  ...change,
});

describe('the right panel state', () => {
  it('starts empty', () => {
    expect(INITIAL_STATE).toMatchObject({ activity: [], review: undefined, takeovers: [], identity: undefined });
  });

  it('takes activity with the review state, replacing both', () => {
    const entries = [entry('f2'), entry('f1')];
    const review = { nextAt: '2026-12-08T07:00:00.000Z', quiet: false, pending: 2 };
    const state = appReducer(INITIAL_STATE, { t: 'activity', entries, review });
    expect(state.activity).toBe(entries);
    expect(state.review).toBe(review);
    const next = appReducer(state, {
      t: 'activity',
      entries: [entry('f3', { kind: 'review', conversation: 'main', status: 'quiet', count: 2 })],
      review: { quiet: true, pending: 0 },
    });
    expect(next.activity.map(e => e.id)).toEqual(['f3']);
    expect(next.review).toEqual({ quiet: true, pending: 0 });
  });

  it('takes the takeovers and the identity (without its tag)', () => {
    const takeovers = [{ tookOverAt: '2026-12-07T09:00:00.000Z' }];
    let state = appReducer(INITIAL_STATE, { t: 'takeovers', takeovers });
    expect(state.takeovers).toBe(takeovers);
    state = appReducer(state, { t: 'identity', name: 'Mose', inboxCount: 2 });
    expect(state.identity).toEqual({ name: 'Mose', inboxCount: 2 });
  });

  it("takes the agent's name from the identity, so a rename shows without a reconnect", () => {
    let state = appReducer(INITIAL_STATE, { t: 'welcome', protocol: 1, agentName: 'Mose' });
    state = appReducer(state, { t: 'identity', name: 'Nova', inboxCount: 0 });
    expect(state.agentName).toBe('Nova');
  });

  it('keeps them while offline', () => {
    const messages: ServerMessage[] = [
      { t: 'activity', entries: [entry('f1')], review: { quiet: false, pending: 1 } },
      { t: 'takeovers', takeovers: [{ tookOverAt: '2026-12-07T09:00:00.000Z' }] },
      { t: 'identity', name: 'Mose', inboxCount: 0 },
    ];
    const state = messages.reduce(appReducer, INITIAL_STATE);
    const offline = linkChanged(state, 'connecting');
    expect(offline.activity).toBe(state.activity);
    expect(offline.review).toBe(state.review);
    expect(offline.takeovers).toBe(state.takeovers);
    expect(offline.identity).toBe(state.identity);
  });

  it('changes nothing for agent.notify', () => {
    const notice: ServerMessage = {
      t: 'agent.notify',
      kind: 'review',
      title: 'Mose',
      text: 'Notes are in the interview topic.',
      at: '2026-12-07T08:11:00.000Z',
      conversation: 'main',
    };
    expect(appReducer(INITIAL_STATE, notice)).toBe(INITIAL_STATE);
  });
});
