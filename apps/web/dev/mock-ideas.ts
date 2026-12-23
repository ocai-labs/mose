// Ideas on the dev mock host: three personal ideas, the host's catalogue, the settings, and Refresh that makes a new
// batch after a moment (twice a day here). Dev only.
import type { IdeaCard, IdeasState, ServerMessage } from '@mose/protocol';
import { CATALOGUE } from '../../host/src/ideas/catalogue.ts';
import { broadcast, type Client } from './mock-chat.ts';
import type { MockDomain } from './mock-domains.ts';

const ago = (hours: number) => new Date(Date.now() - hours * 3600_000).toISOString();

const idea = (id: string, over: Partial<IdeaCard>): IdeaCard => ({
  id,
  title: 'Plan Lisbon days',
  what: 'Draft a three-day plan for your Lisbon trip in March, with walks near the hotel you picked.',
  why: 'You booked the flights on Tuesday.',
  source: { kind: 'journal', ref: '2026-12-10', label: 'Journal 2026-12-10' },
  category: 'interests',
  prompt: 'Help me plan three days in Lisbon in March.',
  createdAt: ago(5),
  state: 'new',
  ...over,
});

let ideas: IdeaCard[] = [
  idea('idea_1', {}),
  idea('idea_2', {
    title: 'Watch example.com for a drop',
    what: 'Check the registrar each morning and tell you when example.com is under $20.',
    why: 'It fell to $24 yesterday.',
    source: { kind: 'goal', ref: 'goal_domain', label: 'Goal: Buy example.com under $20' },
    category: 'shopping',
    prompt: 'Watch example.com each morning and tell me when it is under $20.',
  }),
  idea('idea_3', {
    title: 'Renew your passport',
    what: 'Find the renewal form and the documents you need, and remind you a week before your trip.',
    why: 'It is on your NOW list.',
    source: { kind: 'now', ref: 'N1', label: 'NOW: Renew passport' },
    category: 'productivity',
    prompt: 'Help me renew my passport before March.',
  }),
];
let settings: Pick<IdeasState, 'enabled' | 'auto' | 'count'> = { enabled: true, auto: 'daily', count: 4 };
let seenAt = ago(24);
let manualLeft = 2;
let generating = false;
const feedback = new Map<string, 'liked' | 'started' | 'hidden'>();

function state(): IdeasState {
  return {
    ...settings,
    ideas,
    catalogue: CATALOGUE.filter(entry => feedback.get(entry.id) !== 'hidden').map(({ needs: _n, ...entry }) => ({
      ...entry,
      liked: feedback.get(entry.id) === 'liked',
      started: feedback.get(entry.id) === 'started',
    })),
    newCount: ideas.filter(each => each.createdAt > seenAt).length,
    manualLeft,
    manualPerDay: 3,
    generating,
    lastGeneratedAt: ago(5),
  };
}
const push = () => broadcast({ t: 'agent.ideas', ...state() });
const answer = (client: Client, requestId: string): void =>
  client.send({ t: 'ideas.state', requestId, ideas: state() });
const refuse = (client: Client, requestId: string, message: string) =>
  client.send({ t: 'error', code: 'input', message, requestId } as ServerMessage);

export const ideasDomain: MockDomain = {
  hello: client => client.send({ t: 'agent.ideas', ...state() }),
  handlers: {
    'ideas.get': (client, { requestId }) => answer(client, requestId),
    'ideas.seen': (client, { requestId }) => {
      seenAt = new Date().toISOString();
      answer(client, requestId);
      push();
    },
    'ideas.regenerate': (client, { requestId }) => {
      if (manualLeft <= 0) return refuse(client, requestId, 'No refreshes left today (3 a day).');
      manualLeft--;
      generating = true;
      push();
      setTimeout(() => {
        generating = false;
        ideas = [
          idea(`idea_${Date.now()}`, {
            title: 'Compare March flights home',
            what: 'Compare the flights back from Lisbon on March 20 and 21 and list the cheapest three.',
            why: 'Your return date is still open.',
            createdAt: new Date().toISOString(),
          }),
          ...ideas.filter(each => each.state === 'liked'),
        ];
        answer(client, requestId);
        push();
      }, 1500);
    },
    'ideas.feedback': (client, { requestId, ideaId, catalogId, kind }) => {
      if (ideaId) {
        if (kind === 'not_interested') ideas = ideas.filter(each => each.id !== ideaId);
        else ideas = ideas.map(each => (each.id === ideaId ? { ...each, state: 'liked' } : each));
      } else if (catalogId) feedback.set(catalogId, kind === 'not_interested' ? 'hidden' : 'liked');
      answer(client, requestId);
      push();
    },
    'ideas.start': (client, { requestId, ideaId, catalogId }) => {
      const found = ideas.find(each => each.id === ideaId) ?? CATALOGUE.find(entry => entry.id === catalogId);
      if (!found) return refuse(client, requestId, 'No such idea.');
      if (ideaId) ideas = ideas.map(each => (each.id === ideaId ? { ...each, state: 'accepted' } : each));
      else if (catalogId) feedback.set(catalogId, 'started');
      client.send({ t: 'ideas.started', requestId, prompt: found.prompt, title: found.title });
      push();
    },
    'ideas.configure': (client, { requestId, settings: next }) => {
      settings = {
        ...settings,
        ...Object.fromEntries(Object.entries(next).filter(([, value]) => value !== undefined)),
      };
      answer(client, requestId);
      push();
    },
  },
};
