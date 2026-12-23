// The first-run intro without a real model: on a new install (default name, empty main) the host posts a greeting and
// a name card with three names from the pool and Other, waits with no limit, writes the picked name and says
// "{name} it is." with a note for main's next turn; a name too long is asked for again in the chat; the user writing
// in main instead ends the card with a note naming what it offered. It is decided once (an install that is not new
// never gets it) and a card a restart left pending waits again. Through the real host: a page sees it, answers it,
// gets the name at once, the next turn's input carries the note, and a restart shows nothing twice.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChatItem, RequestItem } from '@mose/protocol';
import { afterEach, describe, expect, it } from 'vitest';
import { createHost, type Host, type HostParts } from '../../src/app.ts';
import { TranscriptStore } from '../../src/chat/transcript.ts';
import type { ObjectCaller } from '../../src/model/object.ts';
import { RequestCards } from '../../src/requests/cards.ts';
import { answerChoice } from '../../src/requests/choice.ts';
import {
  FIRST_RUN_IDS,
  FIRST_RUN_NAMES,
  FirstRun,
  type FirstRunHost,
  HELLO,
  NAME_QUESTION,
  pickNames,
} from '../../src/requests/first-run.ts';
import { fakeConsole, fakeRunner, fakeVncPipe } from './helpers/fake-box.ts';
import { config, listen, page, signUp } from './helpers/host-page.ts';
import { promptText, scriptedModel, until } from './helpers/scripted-model.ts';

/** A fixed sequence for pickNames: always the first name left in the pool. */
const first = () => 0;

function fakeHost(options: { isNew?: boolean; decided?: boolean; items?: ChatItem[]; waitMs?: number } = {}) {
  const cards = new RequestCards({ choice: answerChoice }, { waitMs: options.waitMs ?? 60 * 60_000 });
  const items = new Map((options.items ?? []).map(item => [item.id, item] as const));
  const posted: ChatItem[] = [];
  const notes: string[] = [];
  const renamed: string[] = [];
  const events: string[] = [];
  let decided = options.decided ?? false;
  const host: FirstRunHost = {
    isNew: () => options.isNew ?? true,
    decided: () => decided,
    markDecided: () => {
      events.push('decided');
      decided = true;
    },
    item: id => items.get(id),
    post: item => {
      events.push(`post ${item.id}`);
      items.set(item.id, item);
      posted.push(item);
    },
    ask: (item, end) => cards.hostCard('main', item, shown => host.post(shown), end),
    rename: async name => {
      renamed.push(name);
    },
    note: text => notes.push(text),
  };
  const card = () => items.get(FIRST_RUN_IDS.card) as RequestItem | undefined;
  const answer = (value: { selected: string[]; other?: string }) =>
    cards.answer('main', FIRST_RUN_IDS.card, { answers: { name: value } });
  return { host, cards, posted, notes, renamed, events, card, answer, isDecided: () => decided };
}

describe('the first-run intro', () => {
  it('picks three different names from the pool', () => {
    expect(pickNames(first)).toEqual(FIRST_RUN_NAMES.slice(0, 3));
    const names = pickNames();
    expect(new Set(names).size).toBe(3);
    for (const name of names) expect(FIRST_RUN_NAMES).toContain(name);
  });

  it('greets, asks with a card, and names the agent with the pick', async () => {
    const f = fakeHost();
    const run = new FirstRun(f.host, first).start();
    await until(() => f.card() !== undefined);
    // Decided before anything shows, so a restart mid-intro never shows it again.
    expect(f.events.slice(0, 3)).toEqual(['decided', `post ${FIRST_RUN_IDS.hello}`, `post ${FIRST_RUN_IDS.card}`]);
    expect(f.posted[0]).toMatchObject({ kind: 'agent', text: HELLO, done: true });
    expect(f.card()).toMatchObject({ kind: 'request', type: 'choice', status: 'pending', text: NAME_QUESTION });
    expect(f.card()!.params).toEqual({
      questions: [
        {
          id: 'name',
          question: NAME_QUESTION,
          multiple: false,
          allowOther: true,
          options: [
            { id: 'name-1', label: 'Nova' },
            { id: 'name-2', label: 'Atlas' },
            { id: 'name-3', label: 'Juniper' },
          ],
        },
      ],
    });
    f.answer({ selected: ['name-2'] });
    await run;
    expect(f.card()).toMatchObject({ status: 'answered' });
    expect(f.renamed).toEqual(['Atlas']);
    expect(f.posted.at(-1)).toMatchObject({ id: FIRST_RUN_IDS.named, kind: 'agent', text: 'Atlas it is.' });
    expect(f.notes).toEqual([expect.stringMatching(/the user chose "Atlas".*Do not greet the user again/)]);
  });

  it('takes a typed name, and asks again in the chat for one too long', async () => {
    const typed = fakeHost();
    const named = new FirstRun(typed.host, first).start();
    await until(() => typed.card() !== undefined);
    typed.answer({ selected: [], other: '  Bea  ' });
    await named;
    expect(typed.renamed).toEqual(['Bea']);

    const long = fakeHost();
    const refused = new FirstRun(long.host, first).start();
    await until(() => long.card() !== undefined);
    long.answer({ selected: [], other: 'x'.repeat(41) });
    await refused;
    expect(long.renamed).toEqual([]);
    expect(long.posted.at(-1)).toMatchObject({
      id: FIRST_RUN_IDS.tooLong,
      text: 'A name can be up to 40 characters. Tell me another one in the chat.',
    });
    expect(long.notes).toEqual([expect.stringMatching(/too long.*self_set/)]);
  });

  it('waits with no limit: it holds no turn up', async () => {
    const f = fakeHost({ waitMs: 5 });
    void new FirstRun(f.host, first).start();
    await until(() => f.card() !== undefined);
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(f.card()!.status).toBe('pending');
  });

  it('ends when the user writes in main instead, and tells that turn what it offered', async () => {
    const f = fakeHost();
    const intro = new FirstRun(f.host, first);
    intro.userWrote();
    expect(f.notes).toEqual([]);
    const run = intro.start();
    await until(() => f.card() !== undefined);
    intro.userWrote();
    // The note is there at once: the turn the message starts takes it.
    expect(f.notes).toEqual([
      expect.stringMatching(/offering Nova, Atlas, Juniper.*wrote this message instead.*self_set/),
    ]);
    await run;
    expect(f.card()!.status).toBe('expired');
    expect(f.renamed).toEqual([]);
    intro.userWrote();
    expect(f.notes).toHaveLength(1);
  });

  it('shows nothing on an install that is not new, then or later', async () => {
    const f = fakeHost({ isNew: false });
    await new FirstRun(f.host, first).start();
    expect(f.isDecided()).toBe(true);
    expect(f.posted).toEqual([]);
    await new FirstRun({ ...f.host, isNew: () => true }, first).start();
    expect(f.posted).toEqual([]);
  });

  it('lets a card a restart left pending wait again, without greeting twice', async () => {
    const before = fakeHost();
    void new FirstRun(before.host, () => 0.5).start();
    await until(() => before.card() !== undefined);
    const left = before.card()!;

    const after = fakeHost({ decided: true, items: [before.posted[0]!, left] });
    const run = new FirstRun(after.host, first).start();
    await until(() => after.cards.waiting('main', FIRST_RUN_IDS.card) !== undefined);
    expect(after.posted.map(item => item.id)).toEqual([FIRST_RUN_IDS.card]);
    const label = (left.params.questions as { options: { id: string; label: string }[] }[])[0]!.options[0]!.label;
    after.answer({ selected: ['name-1'] });
    await run;
    expect(after.renamed).toEqual([label]);

    // Answered or ended: nothing waits after the next restart.
    const done = fakeHost({ decided: true, items: [after.card()!] });
    await new FirstRun(done.host, first).start();
    expect(done.posted).toEqual([]);
  });
});

describe('the first-run intro in the real host', () => {
  const hosts: Host[] = [];
  afterEach(async () => {
    for (const host of hosts.splice(0)) await host.close();
  });

  const start = (stateDir: string, scripted = scriptedModel([])) => {
    const objects: ObjectCaller = { object: async () => ({ failed: true, reason: 'unused' }) as never };
    const parts: HostParts = {
      config: config(stateDir),
      log: () => {},
      model: () => ({ id: 'test/scripted', model: scripted.model }),
      objects,
      runner: fakeRunner([]),
      attachConsole: fakeConsole,
      vncPipe: fakeVncPipe,
    };
    const host = createHost(parts);
    hosts.push(host);
    return host;
  };
  const mainItems = (host: Host) => host.conversations.main.snapshot().items;

  it('is answered on a page, names the agent at once, and the next turn hears it', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'mose-first-run-'));
    const scripted = scriptedModel([{ text: 'Happy to help.' }]);
    const host = start(stateDir, scripted);
    const base = await listen(host);
    const cookie = await signUp(base);
    const p = page(base, cookie);
    await p.opened;
    await until(() => p.of('chat.reset').length > 0);
    const shown = p.of('chat.reset')[0]!.items;
    expect(shown.map(item => item.id)).toEqual([FIRST_RUN_IDS.hello, FIRST_RUN_IDS.card]);
    const card = shown[1] as RequestItem;
    const label = (card.params.questions as { options: { id: string; label: string }[] }[])[0]!.options[2]!.label;

    p.send({
      t: 'request.answer',
      requestId: 'r1',
      itemId: FIRST_RUN_IDS.card,
      answer: { answers: { name: { selected: ['name-3'] } } },
    });
    await until(() => p.of('chat.item').some(m => m.item.id === FIRST_RUN_IDS.named));
    expect(p.of('chat.item').find(m => m.item.id === FIRST_RUN_IDS.named)!.item).toMatchObject({
      kind: 'agent',
      text: `${label} it is.`,
    });
    await until(() => p.of('identity').some(identity => identity.name === label));
    expect(readFileSync(join(stateDir, 'memory', 'SOUL.md'), 'utf8')).toContain(`\nName: ${label}\n`);

    p.send({ t: 'chat.send', text: 'Can you help me plan a trip?' });
    await until(() => scripted.calls.length > 0);
    const input = promptText(scripted.calls[0]!.prompt.at(-1));
    expect(input).toContain(`the user chose "${label}"`);
    expect(input).toContain('Can you help me plan a trip?');
    p.socket.close();

    // A restart shows nothing twice.
    await host.close();
    hosts.splice(hosts.indexOf(host), 1);
    const again = start(stateDir);
    await new Promise(resolve => setTimeout(resolve, 20));
    const items = mainItems(again);
    expect(items.filter(item => item.id === FIRST_RUN_IDS.hello)).toHaveLength(1);
    expect(items.find(item => item.id === FIRST_RUN_IDS.card)).toMatchObject({ status: 'answered' });
  });

  it('ends the card when the user writes in main instead, and that turn hears why', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'mose-first-run-'));
    const scripted = scriptedModel([{ text: 'Sure.' }]);
    const host = start(stateDir, scripted);
    const base = await listen(host);
    const p = page(base, await signUp(base));
    await p.opened;
    await until(() => p.of('chat.reset').length > 0);
    p.send({ t: 'chat.send', text: 'Call yourself Kit' });
    await until(() => scripted.calls.length > 0);
    const input = promptText(scripted.calls[0]!.prompt.at(-1));
    expect(input).toContain('they wrote this message instead');
    expect(input).toContain('Call yourself Kit');
    await until(() =>
      p
        .of('chat.item')
        .some(m => m.item.id === FIRST_RUN_IDS.card && m.item.kind === 'request' && m.item.status === 'expired'),
    );
    p.socket.close();
  });

  it('keeps a pending card answerable across a restart', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'mose-first-run-'));
    const host = start(stateDir);
    await until(() => mainItems(host).some(item => item.id === FIRST_RUN_IDS.card));
    await host.close();
    hosts.splice(hosts.indexOf(host), 1);

    const again = start(stateDir);
    const base = await listen(again);
    const p = page(base, await signUp(base));
    await p.opened;
    await until(() => p.of('chat.reset').length > 0);
    expect(p.of('chat.reset')[0]!.items.map(item => item.id)).toEqual([FIRST_RUN_IDS.hello, FIRST_RUN_IDS.card]);
    p.send({
      t: 'request.answer',
      requestId: 'r1',
      itemId: FIRST_RUN_IDS.card,
      answer: { answers: { name: { selected: [], other: 'Bea' } } },
    });
    await until(() => p.of('identity').some(identity => identity.name === 'Bea'));
    p.socket.close();
  });

  it('does not show on an install that kept the default name but has a topic', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'mose-first-run-'));
    const before = new TranscriptStore(join(stateDir, 'transcript.db'));
    before.createTopic('topic-1', 'Trip plans');
    before.close();
    const host = start(stateDir);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(mainItems(host)).toEqual([]);
  });

  it('does not show when SOUL.md already has a name', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'mose-first-run-'));
    mkdirSync(join(stateDir, 'memory'), { recursive: true });
    writeFileSync(join(stateDir, 'memory', 'SOUL.md'), '# SOUL\n\nName: Ada\n');
    const host = start(stateDir);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(mainItems(host)).toEqual([]);
  });
});
