// Goals on the dev mock host: two goals, one tracked by the domain-price task, with a timeline; pausing pauses its
// tasks and done or dropped cancels them, as the real host does. Dev only.
import type { GoalDetail, GoalStatus, GoalSummary, ServerMessage } from '@mose/protocol';
import { broadcast, type Client } from './mock-chat.ts';
import type { MockDomain } from './mock-domains.ts';
import { schedules, sendSchedules } from './mock-schedules.ts';

const ago = (hours: number) => new Date(Date.now() - hours * 3600_000).toISOString();

const goals: GoalDetail[] = [
  {
    id: 'goal_domain',
    title: 'Buy example.com under $20',
    category: 'finance',
    status: 'active',
    latest: 'example.com dropped to $24',
    latestAt: ago(10),
    percent: 60,
    scheduleIds: ['sched-domains'],
    conversation: 'domains',
    createdAt: ago(80),
    updatedAt: ago(10),
    description: {
      what: 'Register example.com once it costs less than $20 a year.',
      why: 'A short name for the project.',
      success: 'The domain is registered in my account.',
      constraints: 'Never pay without asking me first.',
      tracking: 'Check the price every morning at 9.',
    },
    timeline: [
      { at: ago(10), kind: 'progress', text: 'example.com dropped to $24 (60%)' },
      {
        at: ago(10),
        kind: 'run',
        text: 'Check domain prices: example.com dropped to $24.',
        scheduleId: 'sched-domains',
        status: 'done',
      },
      { at: ago(34), kind: 'run', text: 'Check domain prices', scheduleId: 'sched-domains', status: 'no_change' },
      { at: ago(79), kind: 'link', text: 'Tracked by “Check domain prices”', scheduleId: 'sched-domains' },
      { at: ago(80), kind: 'created', text: 'Goal set: Buy example.com under $20' },
    ],
  },
  {
    id: 'goal_run',
    title: 'Run 5 km without stopping',
    category: 'health',
    status: 'paused',
    latest: 'Goal set: Run 5 km without stopping',
    latestAt: ago(200),
    scheduleIds: [],
    conversation: 'main',
    createdAt: ago(200),
    updatedAt: ago(150),
    description: { what: 'Run 5 km in one go by the end of January.' },
    timeline: [
      { at: ago(150), kind: 'status', text: 'Paused by you' },
      { at: ago(200), kind: 'created', text: 'Goal set: Run 5 km without stopping' },
    ],
  },
];

const summary = ({ description: _d, timeline: _t, ...goal }: GoalDetail): GoalSummary => goal;
const goalsMessage = (): ServerMessage => ({
  t: 'agent.goals',
  goals: [...goals].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map(summary),
});

const WORD: Record<GoalStatus, string> = { active: 'Resumed', paused: 'Paused', done: 'Completed', dropped: 'Dropped' };

function setStatus(goal: GoalDetail, status: GoalStatus) {
  for (const s of schedules.filter(each => goal.scheduleIds.includes(each.id))) {
    if (status === 'paused' && s.status === 'active') s.status = 'paused';
    else if (status === 'active' && s.status === 'paused') s.status = 'active';
    else if ((status === 'done' || status === 'dropped') && (s.status === 'active' || s.status === 'paused')) {
      s.status = 'cancelled';
      delete s.nextAt;
    }
  }
  const at = new Date().toISOString();
  goal.status = status;
  goal.updatedAt = at;
  goal.timeline.unshift({ at, kind: 'status', text: `${WORD[status]} by you` });
  sendSchedules();
  broadcast(goalsMessage());
}

const find = (client: Client, requestId: string, goalId: string) => {
  const goal = goals.find(each => each.id === goalId);
  if (!goal) client.send({ t: 'error', code: 'input', message: `No goal ${goalId}.`, requestId });
  return goal;
};

export const goalsDomain: MockDomain = {
  hello: client => client.send(goalsMessage()),
  handlers: {
    'goal.list': (client, { requestId }) => client.send({ ...goalsMessage(), t: 'goal.listing', requestId } as never),
    'goal.get': (client, { requestId, goalId }) => {
      const goal = find(client, requestId, goalId);
      if (goal) client.send({ t: 'goal.detail', requestId, goal });
    },
    'goal.setStatus': (client, { requestId, goalId, status }) => {
      const goal = find(client, requestId, goalId);
      if (!goal) return;
      if (goal.status !== status) setStatus(goal, status);
      client.send({ t: 'goal.detail', requestId, goal });
    },
  },
};
