// A card's answer on its way (the choice card, the sign-in card) takes no second answer, and Activity's detail asks the
// host for the open entry's detail (again when its row changes; one it cannot have is told without) and closes when it
// opens its conversation. No DOM here: a tiny hook runtime stands in for React's state and effects, and the
// components are called as functions, their elements read as written.
import type { ActivityDetail, ActivityEntry } from '@mose/protocol';
import { MAIN } from '@mose/protocol';
import { isValidElement, type ReactElement } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { CredentialItem, QuestionItem } from '@/lib/requests.ts';
import { topicOf } from './helpers.tsx';

const runtime = vi.hoisted(() => {
  let slots: unknown[] = [];
  let index = 0;
  let pending: (() => void)[] = [];
  let rerender = () => {};
  const changed = (before: unknown[] | undefined, after: unknown[] | undefined) =>
    !before || !after || before.length !== after.length || before.some((value, i) => !Object.is(value, after[i]));
  return {
    useState<T>(initial: T | (() => T)) {
      const i = index++;
      if (!(i in slots)) slots[i] = typeof initial === 'function' ? (initial as () => T)() : initial;
      const set = (next: T | ((previous: T) => T)) => {
        slots[i] = typeof next === 'function' ? (next as (previous: T) => T)(slots[i] as T) : next;
        rerender();
      };
      return [slots[i] as T, set] as const;
    },
    useEffect(effect: () => (() => void) | undefined, deps: unknown[]) {
      const i = index++;
      const previous = slots[i] as { deps: unknown[]; cleanup?: (() => void) | undefined } | undefined;
      if (previous && !changed(previous.deps, deps)) return;
      pending.push(() => {
        previous?.cleanup?.();
        slots[i] = { deps, cleanup: effect() };
      });
    },
    renderHook<T>(hook: () => T) {
      slots = [];
      let result!: T;
      let rendering = false;
      let dirty = false;
      const run = () => {
        if (rendering) {
          dirty = true;
          return;
        }
        rendering = true;
        do {
          dirty = false;
          index = 0;
          result = hook();
          const effects = pending;
          pending = [];
          for (const effect of effects) effect();
        } while (dirty);
        rendering = false;
      };
      rerender = run;
      run();
      return {
        get current() {
          return result;
        },
        /** Renders again, as when the store the component reads changed. */
        rerender: run,
      };
    },
  };
});
vi.mock('react', async original => ({
  ...(await original<typeof import('react')>()),
  useState: runtime.useState,
  useEffect: runtime.useEffect,
}));
// The page as the components read it; a test sets it.
const page = vi.hoisted(() => ({
  state: { activity: [] as unknown[], topics: [] as unknown[] },
  seq: 1,
  answerChoice: (..._args: unknown[]): Promise<void> => Promise.resolve(),
  // The same object every render, as the session's domains are.
  feed: { detail: (_id: string): Promise<unknown> => Promise.resolve({}) },
}));
vi.mock('@/lib/connection/context.ts', async original => ({
  ...(await original<typeof import('@/lib/connection/context.ts')>()),
  useServices: () => ({
    session: { domains: { requests: { answerChoice: page.answerChoice }, feed: page.feed }, fail: () => {} },
  }),
  useSituation: () => ({ blocked: { actions: false, send: false } }),
  useUnavailable: () => false,
  useConversation: () => ({ turn: { seq: page.seq } }),
  useAppState: <T,>(select: (state: typeof page.state) => T) => select(page.state),
}));
vi.mock('@/hooks/use-now.ts', () => ({ useNow: () => Date.parse('2026-12-07T12:00:00Z') }));

const { useSend } = await import('@/components/question-card.tsx');
const { CredentialCard, CredentialDialogForm } = await import('@/components/credential-card.tsx');
const { Activity, ActivityList } = await import('@/components/agent-panel/activity.tsx');
const { TaskDetail, TaskDialog } = await import('@/components/task-dialog.tsx');
const { Button } = await import('@/components/ui/button');
const { Dialog } = await import('@/components/ui/dialog');

type Element = ReactElement<Record<string, unknown>>;
/** Every element in a tree as written (nothing rendered), looking inside props. */
function* elements(node: unknown): Generator<Element> {
  if (Array.isArray(node)) {
    for (const child of node) yield* elements(child);
    return;
  }
  if (!isValidElement(node)) return;
  const element = node as Element;
  yield element;
  for (const value of Object.values(element.props)) if (value && typeof value === 'object') yield* elements(value);
}
const find = (tree: unknown, type: unknown) => [...elements(tree)].find(element => element.type === type)?.props;
const settle = () => new Promise(done => setTimeout(done, 0));

// Fictional data only.
const choice = (extra: Partial<QuestionItem> = {}): QuestionItem => ({
  id: 'q-1',
  at: '2026-12-01T10:00:00.000Z',
  questions: [
    { id: 'city', question: 'Which city?', multiple: false, allowOther: false, options: [{ id: 'sf', label: 'SF' }] },
  ],
  status: 'pending',
  ...extra,
});

describe('the choice card while its answer is on its way', () => {
  it('stays busy through new turn snapshots and takes no second answer until the host answers', async () => {
    let answered = () => {};
    const answerChoice = vi.fn(() => new Promise<void>(done => (answered = done)));
    page.answerChoice = answerChoice;
    const card = runtime.renderHook(() => useSend(choice(), MAIN));
    void card.current.submit({ city: { selected: ['sf'] } });
    expect(card.current.busy).toBe(true);
    // The turn moves on (a new snapshot renders the card again) while the answer waits.
    page.seq++;
    card.rerender();
    expect(card.current.busy).toBe(true);
    void card.current.submit({ city: { selected: ['sf'] } });
    expect(answerChoice).toHaveBeenCalledTimes(1);

    answered();
    await settle();
    expect(card.current.busy).toBe(false);
  });
  it('is no longer busy once the card is no longer pending', () => {
    page.answerChoice = () => new Promise<void>(() => {});
    let item = choice();
    const card = runtime.renderHook(() => useSend(item, MAIN));
    void card.current.submit({ city: { selected: ['sf'] } });
    expect(card.current.busy).toBe(true);
    item = choice({ status: 'answered' });
    card.rerender();
    expect(card.current).toMatchObject({ busy: false, locked: true });
  });
});

const credential: CredentialItem = {
  id: 'c-1',
  at: '2026-12-01T10:00:00.000Z',
  site: 'example.com',
  status: 'pending',
};

describe('the sign-in card while its answer is on its way', () => {
  it('keeps it when the dialog is closed and opened again', () => {
    const card = runtime.renderHook(() => CredentialCard({ item: credential, conversation: MAIN }));
    const open = () => (find(card.current, Button)!.onClick as () => void)();
    open();
    expect(find(card.current, Dialog)!.open).toBe(true);
    (find(card.current, CredentialDialogForm)!.onBusy as (busy: string) => void)('save');
    (find(card.current, Dialog)!.onOpenChange as (open: boolean) => void)(false);
    expect(find(card.current, Dialog)!.open).toBe(false);
    open();
    expect(find(card.current, CredentialDialogForm)!.busy).toBe('save');
  });
});

describe("Activity's detail", () => {
  const entry: ActivityEntry = {
    id: 'a1',
    conversation: 'topic-1',
    kind: 'run',
    title: 'Interview questions',
    summary: 'Three new questions.',
    at: '2026-12-07T08:00:00Z',
    status: 'done',
    kept: true,
  };

  it("asks the host for the open entry's detail and shows it once it comes, asking again when its row changes", async () => {
    const asked: string[] = [];
    const answers: ((detail: ActivityDetail) => void)[] = [];
    page.feed.detail = id => {
      asked.push(id);
      return new Promise(done => answers.push(done));
    };
    let open: ActivityEntry | null = null;
    const dialog = runtime.renderHook(() => TaskDialog({ entry: open, onClose: () => {} }));
    expect(asked).toEqual([]);
    open = entry;
    dialog.rerender();
    expect(asked).toEqual(['a1']);
    // Until it comes, the timeline says Loading….
    expect(find(dialog.current, TaskDetail)).toMatchObject({ entry, detail: undefined });
    const detail: ActivityDetail = {
      request: 'Two questions, please',
      steps: [{ id: 's1', tool: 'browser_navigate', done: true, success: true }],
      reply: 'LC 480 and LC 146.',
    };
    answers[0]!(detail);
    await settle();
    expect(find(dialog.current, TaskDetail)!.detail).toEqual(detail);
    // A new broadcast of the same row asks nothing; its note landing does, and the old detail shows meanwhile.
    open = { ...entry };
    dialog.rerender();
    expect(asked).toEqual(['a1']);
    open = { ...entry, title: 'Find two questions' };
    dialog.rerender();
    expect(asked).toEqual(['a1', 'a1']);
    expect(find(dialog.current, TaskDetail)!.detail).toEqual(detail);
    const noted = { ...detail, lines: [{ ids: ['s1'], text: 'Opened the list', ok: true }] };
    answers[1]!(noted);
    await settle();
    expect(find(dialog.current, TaskDetail)!.detail).toEqual(noted);
  });

  it('tells an entry the host cannot give from its row alone, with no error', async () => {
    page.feed.detail = () => Promise.reject(new Error('This activity is no longer kept.'));
    const dialog = runtime.renderHook(() => TaskDialog({ entry, onClose: () => {} }));
    await settle();
    expect(find(dialog.current, TaskDetail)!.detail).toEqual({});
  });

  it('closes when it opens its side chat', () => {
    page.state = { activity: [entry], topics: [topicOf('topic-1')] };
    const onOpen = vi.fn();
    const panel = runtime.renderHook(() => Activity({ onOpen }));
    (find(panel.current, ActivityList)!.onDetail as (id: string) => void)('a1');
    expect(find(panel.current, TaskDialog)!.entry).toBe(entry);
    (find(panel.current, TaskDialog)!.onOpen as () => void)();
    expect(onOpen).toHaveBeenCalledWith('topic-1');
    expect(find(panel.current, TaskDialog)!.entry).toBeNull();
  });
});
