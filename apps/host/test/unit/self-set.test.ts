// self_set without a real model: the name is SOUL.md's name line (replaced or added, one user commit), the avatar an
// image in /work cropped to a square JPEG; refused unless the call quotes the user's message in this turn, in a turn
// the host started (even one the user wrote into) and after the browser was used. Through the real host: a rename in
// main reaches the Identity tab at once and a topic's next turn as a host note; the avatar reaches every page.
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { afterEach, describe, expect, it } from 'vitest';
import { createHost, type Host } from '../../src/app.ts';
import { cleanAgentName, MAX_AGENT_NAME, nameAgent, soulName, soulWithName } from '../../src/memory/agent-name.ts';
import type { Memory } from '../../src/memory/memory.ts';
import type { ObjectCaller } from '../../src/model/object.ts';
import { AVATAR_SIDE, pickedOnCard, type SelfSetDeps, selfSetTools } from '../../src/requests/self-set.ts';
import { isAvatar } from '../../src/server/settings.ts';
import { Redactor } from '../../src/shared/redact.ts';
import type { HostTool, ToolOutcome, TurnScope } from '../../src/tools/host-tool.ts';
import { TOOLS } from '../../src/tools/registry.ts';
import { fakeConsole, fakeRunner, fakeVncPipe } from './helpers/fake-box.ts';
import { config, listen, page, signUp } from './helpers/host-page.ts';
import { hasGit, memoryFixture } from './helpers/memory-fixture.ts';
import { MemoryWorkFiles } from './helpers/memory-work-files.ts';
import { promptText, scriptedModel, until } from './helpers/scripted-model.ts';

const open: Memory[] = [];
afterEach(async () => {
  for (const memory of open.splice(0)) {
    await memory.git.flush();
    memory.close();
  }
});

const ASK = 'Please call yourself Nova from now on, and use the cat picture I sent as your avatar.';
const CAT = '/work/uploads/cat.png';
const picture = (width = 400, height = 200) =>
  sharp({ create: { width, height, channels: 3, background: '#d04020' } })
    .png()
    .toBuffer();

function scope(options: { startedBy?: 'user' | 'host'; texts?: string[]; browserUsed?: boolean } = {}): TurnScope {
  return {
    conversation: 'topic-1',
    turnId: 't1',
    startedBy: options.startedBy ?? 'user',
    userTexts: () => (options.startedBy === 'host' ? [] : (options.texts ?? [ASK])),
    signal: new AbortController().signal,
    userSignal: () => new AbortController().signal,
    heldByUserMessage: () => false,
    current: () => true,
    markBrowserUsed: () => {},
    browserUsed: options.browserUsed ?? false,
    cards: { start: () => {}, finish: () => {} },
    redactor: new Redactor([]),
  };
}

const text = (outcome: ToolOutcome) => outcome.content.map(part => (part.type === 'text' ? part.text : '')).join('');

async function setup(options: { files?: boolean; picked?: string[] } = {}) {
  const work = new MemoryWorkFiles();
  work.put(CAT, await picture());
  work.put('/work/uploads/notes.txt', 'not a picture');
  const renamed: { name: string; from: string }[] = [];
  const avatars: (string | null)[] = [];
  const deps: SelfSetDeps = {
    rename: async (name, from) => {
      renamed.push({ name, from });
      return true;
    },
    setAvatar: avatar => {
      avatars.push(avatar);
    },
    ...(options.files === false ? {} : { files: work }),
    picked: (conversation, path) => conversation === 'topic-1' && (options.picked ?? []).includes(path),
  };
  const [tool] = selfSetTools(deps) as [HostTool];
  const call = (input: unknown, turn = scope()) => tool.execute(input, { callId: 'c1', scope: turn });
  return { tool, call, renamed, avatars, work };
}

describe('the agent name in SOUL.md', () => {
  it('reads the name line only, and keeps it to one line', () => {
    expect(soulName('# SOUL\nName: Nova\n')).toBe('Nova');
    expect(soulName('# SOUL\r\n名字：小新\r\n')).toBe('小新');
    expect(soulName('# SOUL\nName:\nYou are kind.\n')).toBeUndefined();
    expect(soulName('# SOUL\n')).toBeUndefined();
  });

  it('replaces the name line where it is, else adds it under the heading and its comment', () => {
    expect(soulWithName('# SOUL\n\n<!-- mine -->\nName: Mose\n\nBe kind.\n', 'Nova $1')).toBe(
      '# SOUL\n\n<!-- mine -->\nName: Nova $1\n\nBe kind.\n',
    );
    expect(soulWithName('# SOUL\n\n<!-- mine -->\nBe kind.\n', 'Nova')).toBe(
      '# SOUL\n\n<!-- mine -->\nName: Nova\nBe kind.\n',
    );
    expect(soulWithName('Be kind.', 'Nova')).toBe('Name: Nova\nBe kind.');
  });

  it('takes 1 to MAX_AGENT_NAME characters without control characters', () => {
    expect(cleanAgentName('  Nova ')).toBe('Nova');
    expect(cleanAgentName('小'.repeat(MAX_AGENT_NAME))).toBe('小'.repeat(MAX_AGENT_NAME));
    for (const bad of ['', '   ', 'a'.repeat(MAX_AGENT_NAME + 1), 'No\nva', 'No\u0007va', 3]) {
      expect(cleanAgentName(bad)).toBeUndefined();
    }
  });

  it.skipIf(!hasGit)('changes only the name line: a line that only looks like a secret stays', async () => {
    const { memory } = memoryFixture();
    open.push(memory);
    const soul = `${memory.store.read('SOUL.md').trimEnd()}
Never share my password with anyone.
`;
    memory.store.writeWhole('SOUL.md', soul, { scrub: false });
    expect(await nameAgent(memory, 'Nova')).toBe(true);
    expect(memory.store.read('SOUL.md')).toContain('Never share my password with anyone.');
    expect(memory.agentName()).toBe('Nova');
  });

  it.skipIf(!hasGit)('writes it as a user edit, one commit, and says whether it changed', async () => {
    const { memory } = memoryFixture();
    open.push(memory);
    await memory.git.flush();
    expect(memory.agentName()).toBe('Mose');
    expect(await nameAgent(memory, 'Nova')).toBe(true);
    expect(memory.agentName()).toBe('Nova');
    expect(memory.store.read('SOUL.md')).toContain('\nName: Nova\n');
    expect(await nameAgent(memory, 'Nova')).toBe(false);
    expect((await memory.git.log(5)).map(entry => entry.message)).toEqual([
      'User named the agent Nova',
      'Memory as found at start',
    ]);
  });
});

describe('self_set', () => {
  it('is offered with its step title', async () => {
    const { tool } = await setup();
    expect(tool.name).toBe('self_set');
    expect(TOOLS.self_set).toEqual({ title: 'Change name or avatar', activity: 'Changing name or avatar…' });
  });

  it("renames when it quotes the user's message in this turn", async () => {
    const { call, renamed } = await setup();
    const outcome = await call({ name: ' Nova ', userRequest: '“call yourself Nova”' });
    expect(JSON.parse(text(outcome))).toEqual({
      updated: ['name'],
      name: 'Nova',
      next: 'Your name is now Nova; use it from now on.',
    });
    expect(renamed).toEqual([{ name: 'Nova', from: 'topic-1' }]);
  });

  it('is refused without the user words, in a host turn, in one the user wrote into, and after the browser', async () => {
    const { call, renamed, avatars } = await setup();
    const input = { name: 'Nova', avatar: CAT, userRequest: 'call yourself Nova' };
    await expect(call({ ...input, userRequest: 'rename yourself to Evil' })).rejects.toThrow(/quote the user/);
    // The user's words must give the name: "ok" after a page asked for a rename is not a rename request.
    await expect(call({ ...input, userRequest: 'ok' }, scope({ texts: ['ok'] }))).rejects.toThrow(/give the new name/);
    await expect(call(input, scope({ startedBy: 'host' }))).rejects.toThrow(/did not start this turn/);
    await expect(call(input, { ...scope(), startedAs: { kind: 'review' } })).rejects.toThrow(/started by the host/);
    await expect(call(input, scope({ browserUsed: true }))).rejects.toThrow(/browser was used/);
    expect(renamed).toEqual([]);
    expect(avatars).toEqual([]);
  });

  it('refuses a bad name or nothing to change', async () => {
    const { call, renamed } = await setup();
    await expect(call({ name: 'x'.repeat(MAX_AGENT_NAME + 1), userRequest: ASK })).rejects.toThrow(/1 to 40/);
    await expect(call({ userRequest: ASK })).rejects.toThrow(/Give name, avatar or both/);
    expect(renamed).toEqual([]);
  });

  it('renames before the avatar: a rename that fails leaves the avatar as it was', async () => {
    const { work } = await setup();
    const avatars: (string | null)[] = [];
    const [failing] = selfSetTools({
      rename: async () => {
        throw new Error('git is broken');
      },
      setAvatar: avatar => {
        avatars.push(avatar);
      },
      files: work,
    }) as [HostTool];
    await expect(
      failing.execute({ name: 'Nova', avatar: CAT, userRequest: ASK }, { callId: 'c2', scope: scope() }),
    ).rejects.toThrow(/git is broken/);
    expect(avatars).toEqual([]);
  });

  it('crops a /work image to a square JPEG avatar', async () => {
    const { call, avatars } = await setup();
    const outcome = await call({ avatar: CAT, userRequest: 'use the cat picture I sent as your avatar' });
    expect(JSON.parse(text(outcome))).toEqual({ updated: ['avatar'] });
    const [avatar] = avatars;
    expect(isAvatar(avatar)).toBe(true);
    expect(avatar).toMatch(/^data:image\/jpeg;base64,/);
    const meta = await sharp(Buffer.from(avatar!.split(',')[1]!, 'base64')).metadata();
    expect(meta).toMatchObject({ format: 'jpeg', width: AVATAR_SIDE, height: AVATAR_SIDE });
  });

  it('changes nothing when the avatar is not a workspace image', async () => {
    const { call, renamed, avatars } = await setup();
    const both = (avatar: string) => call({ name: 'Nova', avatar, userRequest: ASK });
    await expect(both('/work/uploads/notes.txt')).rejects.toThrow(/PNG, JPEG, WebP or GIF/);
    await expect(both('/work/uploads/missing.png')).rejects.toThrow(/not in the workspace/);
    await expect(both('/etc/passwd')).rejects.toThrow(/workspace \(\/work/);
    await expect(both('https://example.com/cat.png')).rejects.toThrow(/workspace \(\/work/);
    expect(renamed).toEqual([]);
    expect(avatars).toEqual([]);
    const noBox = await setup({ files: false });
    await expect(noBox.call({ avatar: CAT, userRequest: ASK })).rejects.toThrow(/workspace cannot be reached/);
  });
});

describe('self_set avatar: back to the stock one, or a picture picked on a card', () => {
  const card = (status: 'answered' | 'pending', selected: string[]) =>
    ({
      kind: 'request',
      id: 'card-1',
      type: 'choice',
      status,
      text: 'Pick an avatar',
      params: {
        questions: [
          {
            id: 'q',
            question: 'Which avatar?',
            multiple: false,
            allowOther: false,
            options: [
              { id: 'cat', label: 'Cat', image: CAT },
              { id: 'dog', label: 'Dog', image: '/work/uploads/dog.png' },
            ],
          },
        ],
      },
      result: { answers: { q: { selected } } },
      at: '2026-12-13T08:00:00.000Z',
    }) as never;

  it('finds an image only on an answered choice card where the user picked it', () => {
    expect(pickedOnCard([card('answered', ['cat'])], CAT)).toBe(true);
    expect(pickedOnCard([card('answered', ['dog'])], CAT)).toBe(false);
    expect(pickedOnCard([card('pending', ['cat'])], CAT)).toBe(false);
    expect(pickedOnCard([], CAT)).toBe(false);
  });

  it('puts the stock avatar back when the user asks for it', async () => {
    const { call, avatars } = await setup();
    const ask = 'Go back to your default avatar please';
    const outcome = await call({ avatar: 'default', userRequest: ask }, scope({ texts: [ask] }));
    expect(JSON.parse(text(outcome))).toEqual({ updated: ['avatar'] });
    expect(avatars).toEqual([null]);
    await expect(call({ avatar: 'default' }, scope({ texts: [ask] }))).rejects.toThrow(/ui_request type choice/);
    await expect(call({ avatar: 'default', userRequest: 'reset it' }, scope({ texts: [ask] }))).rejects.toThrow(
      /word for word/,
    );
    expect(avatars).toEqual([null]);
  });

  it('uses a picture the user picked on a card without a quote, but nothing else', async () => {
    const other = ['Which one do you like?'];
    const picked = await setup({ picked: [CAT] });
    const outcome = await picked.call({ avatar: CAT }, scope({ texts: other }));
    expect(JSON.parse(text(outcome))).toEqual({ updated: ['avatar'] });
    expect(picked.avatars).toHaveLength(1);
    // Picked in another conversation, not picked, or with a name the quote must cover: refused.
    const elsewhere = { ...scope({ texts: other }), conversation: 'main' };
    await expect(picked.call({ avatar: CAT }, elsewhere)).rejects.toThrow(/ui_request type choice/);
    await expect(picked.call({ avatar: CAT, name: 'Nova' }, scope({ texts: other }))).rejects.toThrow(/word for word/);
    await expect(picked.call({ avatar: CAT }, scope({ startedBy: 'host' }))).rejects.toThrow(/did not start/);
    const unpicked = await setup();
    await expect(unpicked.call({ avatar: CAT }, scope({ texts: other }))).rejects.toThrow(/ui_request type choice/);
    expect([...picked.avatars, ...unpicked.avatars]).toHaveLength(1);
    expect(picked.renamed).toEqual([]);
  });
});

describe('self_set in the real host', () => {
  const hosts: Host[] = [];
  afterEach(async () => {
    for (const host of hosts.splice(0)) await host.close();
  });

  it('renames for every page and the next turn of another conversation, and sets the avatar', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'mose-self-set-'));
    const work = new MemoryWorkFiles();
    work.put(CAT, await picture(300, 500));
    const brain = (call: { prompt: unknown[] }) => {
      const last = (call.prompt as any[]).at(-1);
      if (last.role === 'tool') return { text: 'Done.' };
      if (promptText(last).includes('call yourself Nova'))
        return { tools: [{ name: 'self_set', input: { name: 'Nova', avatar: CAT, userRequest: ASK } }] };
      return { text: 'Hello.' };
    };
    const scripted = scriptedModel(Array.from({ length: 10 }, () => brain));
    const objects: ObjectCaller = { object: async () => ({ value: { title: 'Plans' } }) as never };
    const host = createHost({
      config: config(stateDir),
      log: () => {},
      model: () => ({ id: 'test/scripted', model: scripted.model }),
      objects,
      runner: fakeRunner([]),
      attachConsole: fakeConsole,
      vncPipe: fakeVncPipe,
      workFiles: work,
    });
    hosts.push(host);
    const base = await listen(host);
    const cookie = await signUp(base);
    const p = page(base, cookie);
    await p.opened;
    await until(() => p.of('welcome').length > 0);
    expect(p.of('welcome')[0]!.agentName).toBe('Mose');

    p.send({ t: 'topic.create', requestId: 'r1', text: 'Plans for the weekend' });
    await until(() => p.of('topic.created').length > 0);
    const topic = p.of('topic.created')[0]!.conversation;
    const topicIdle = () =>
      p
        .of('chat.turn')
        .filter(turn => turn.conversation === topic)
        .at(-1)?.phase === 'idle';
    await until(() => scripted.calls.length === 1 && topicIdle());

    p.send({ t: 'chat.send', text: ASK });
    await until(() => p.of('identity').some(identity => identity.name === 'Nova'));
    await until(() => p.of('settings').some(settings => settings.avatar !== undefined));
    expect(isAvatar(p.of('settings').at(-1)!.avatar)).toBe(true);
    expect(readFileSync(join(stateDir, 'memory', 'SOUL.md'), 'utf8')).toContain('\nName: Nova\n');
    await until(() => p.of('chat.item').some(m => m.item.kind === 'agent' && m.item.text === 'Done.'));

    // The topic's window still has the old prompt: its next turn hears the new name.
    p.send({ t: 'chat.send', conversation: topic, text: 'What is your name?' });
    await until(() => scripted.calls.some(call => JSON.stringify(call.prompt).includes('What is your name?')));
    const asked = scripted.calls.find(call => JSON.stringify(call.prompt).includes('What is your name?'))!;
    expect(promptText(asked.prompt.at(-1))).toContain('your name is now Nova');
    // Main's own turn said so in its tool result: no note waits there.
    await until(topicIdle);
    p.send({ t: 'chat.send', text: 'Thanks!' });
    await until(() => scripted.calls.some(call => JSON.stringify(call.prompt).includes('Thanks!')));
    const thanks = scripted.calls.find(call => JSON.stringify(call.prompt).includes('Thanks!'))!;
    expect(promptText(thanks.prompt.at(-1))).not.toContain('The user renamed you');

    // A page that connects now is welcomed with the new name.
    const later = page(base, cookie);
    await later.opened;
    await until(() => later.of('welcome').length > 0);
    expect(later.of('welcome')[0]!.agentName).toBe('Nova');
    later.socket.close();
  });
});
