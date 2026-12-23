// Signing in, decided by the host, against a fake runner: the saved sign-in first (several: the model
// picks an id), else the sign-in card, and the user's own hand only when they choose it on the card or after an
// attempt on that site in this turn. The password goes from the vault to the runner's login and never to the model or
// the card. Also the runner client lets the host-only login through, and the pages' sign-in messages.
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { MAIN, type ServerMessage } from '@mose/protocol';
import { describe, expect, it } from 'vitest';
import { AgentBrowser } from '../../src/browser/agent-browser.ts';
import { BrowserRunnerClient, type RunnerResult } from '../../src/browser/runner-client.ts';
import { DECLINED, fillsPasswordOn, PLAIN_HTTP, SEVERAL_SAVED, SignIn } from '../../src/browser/sign-in.ts';
import { answerCredential } from '../../src/credentials/card.ts';
import { CredentialVault } from '../../src/credentials/vault.ts';
import { RequestCards } from '../../src/requests/cards.ts';
import { answerChoice } from '../../src/requests/choice.ts';
import { requestTools } from '../../src/requests/tools.ts';
import { Pages } from '../../src/server/pages.ts';
import type { WebSocketConnection } from '../../src/server/websocket.ts';
import { Redactor } from '../../src/shared/redact.ts';
import type { ToolOutcome } from '../../src/tools/host-tool.ts';
import { runTool } from '../../src/tools/wrapper.ts';
import { cardScope } from './helpers/card-scope.ts';
import { fakeProcess, fakeRunner } from './helpers/fake-box.ts';
import { conversationsHarness } from './helpers/harness.ts';
import { until } from './helpers/scripted-model.ts';

const PAGE = 'https://accounts.example.com/login';
const SIGNED_IN: RunnerResult = {
  success: true,
  content: [{ type: 'text', text: '{"url":"https://example.com/home","filled":["username","password"]}' }],
};
const HANDED_OVER: RunnerResult = {
  success: false,
  content: [{ type: 'text', text: 'example.com requires the user to sign in.' }],
  needsUser: 'login_required',
};

function setup(answers: RunnerResult[] = []) {
  const vault = new CredentialVault();
  const runner = fakeRunner(answers);
  const browser = new AgentBrowser({ runner, onWait: () => {}, notice: () => {}, holder: () => 'agent' });
  const cards = new RequestCards({ choice: answerChoice, credential: answerCredential(vault) });
  const signIn = new SignIn({ vault, cards, browser });
  const [list, login] = signIn.tools();
  const [request] = requestTools({ cards, signIn });
  const redactor = new Redactor([], text => vault.redact(text));
  return { vault, runner, browser, cards, signIn, list: list!, login: login!, request: request!, redactor };
}

const text = (outcome: ToolOutcome) => outcome.content.map(part => (part.type === 'text' ? part.text : '')).join('');

describe('browser_login', () => {
  it("signs in with the site's saved sign-in: the runner gets the password, the model only the id", async () => {
    const t = setup([SIGNED_IN]);
    const saved = t.vault.save({ site: 'example.com', username: 'alice', password: 'hunter2!x' });
    const s = cardScope();
    const outcome = await runTool(t.login, { url: PAGE }, 'c1', { ...s.scope, redactor: t.redactor });
    expect(t.runner.calls).toEqual([
      { tool: 'browser_login', args: { url: PAGE, site: 'example.com', username: 'alice', password: 'hunter2!x' } },
    ]);
    expect(outcome.success).toBe(true);
    expect(JSON.parse(text(outcome))).toMatchObject({ credentialId: saved.id, filled: ['username', 'password'] });
    expect(JSON.stringify(outcome)).not.toContain('hunter2');
    expect(s.shown).toEqual([]);
    expect(t.vault.get(saved.id)?.lastUsedAt).toBeTruthy();
  });

  it('lets the model pick when several are saved, and never uses one on another site', async () => {
    const t = setup([SIGNED_IN]);
    const alice = t.vault.save({ site: 'example.com', username: 'alice', password: 'pass-alice' });
    t.vault.save({ site: 'example.com', username: 'bob', password: 'pass-bob' });
    const other = t.vault.save({ site: 'other.org', username: 'carol', password: 'pass-carol' });
    const s = cardScope();
    const several = await t.login.execute({ url: PAGE }, { callId: 'c1', scope: s.scope });
    expect(JSON.parse(text(several))).toMatchObject({ site: 'example.com', next: SEVERAL_SAVED });
    expect(text(several)).not.toContain('pass-');
    await expect(
      t.login.execute({ url: PAGE, credentialId: other.id }, { callId: 'c2', scope: s.scope }),
    ).rejects.toThrow('it is not used on another site');
    await expect(
      t.login.execute({ url: 'ftp://example.com', credentialId: alice.id }, { callId: 'c3', scope: s.scope }),
    ).rejects.toThrow('http or https');
    expect(t.runner.calls).toEqual([]);
    await t.login.execute({ url: PAGE, credentialId: alice.id }, { callId: 'c4', scope: s.scope });
    expect(t.runner.calls[0]!.args).toMatchObject({ username: 'alice', password: 'pass-alice' });
  });

  it('asks on the sign-in card when none is saved, and signs in with what the user saved there', async () => {
    const t = setup([SIGNED_IN]);
    const s = cardScope();
    const pending = t.login.execute({ url: PAGE }, { callId: 'c1', scope: s.scope });
    const card = s.shown[0]!;
    expect(card).toMatchObject({ type: 'credential', status: 'pending', params: { site: 'example.com' } });
    expect(card.text).toBe('Sign in to example.com');
    t.cards.answer(MAIN, card.id, { action: 'save', username: 'alice', password: 'hunter2!x' });
    const outcome = await pending;
    const id = t.vault.list('example.com')[0]!.id;
    expect(JSON.parse(text(outcome))).toMatchObject({ credentialId: id });
    expect(t.runner.calls[0]!.args).toMatchObject({ site: 'example.com', username: 'alice', password: 'hunter2!x' });
    // The card keeps the username and id, never the password.
    expect(s.shown.at(-1)).toMatchObject({
      status: 'answered',
      result: { action: 'save', username: 'alice', credentialId: id },
    });
    expect(JSON.stringify(s.shown)).not.toContain('hunter2');
  });

  it('hands the browser to the user only when they choose it on the card, and stops on their no', async () => {
    const self = setup([HANDED_OVER]);
    const s = cardScope();
    const pending = self.login.execute({ url: PAGE }, { callId: 'c1', scope: s.scope });
    self.cards.answer(MAIN, s.shown[0]!.id, { action: 'self' });
    const outcome = await pending;
    expect(self.runner.calls).toEqual([{ tool: 'browser_login', args: { url: PAGE, handoff: true } }]);
    expect(outcome.status).toBe('user_turn');

    const no = setup();
    const t = cardScope();
    const declined = no.login.execute({ url: PAGE }, { callId: 'c1', scope: t.scope });
    no.cards.answer(MAIN, t.shown[0]!.id, { action: 'decline' });
    expect(text(await declined)).toBe(DECLINED);
    expect(t.shown.at(-1)!.status).toBe('declined');
    expect(no.runner.calls).toEqual([]);
  });

  it('ignores a handoff before a sign-in attempt on the site in this turn, and honours it after one', async () => {
    const t = setup([SIGNED_IN, SIGNED_IN, HANDED_OVER]);
    t.vault.save({ site: 'example.com', username: 'alice', password: 'hunter2!x' });
    const first = cardScope({ turnId: 't1' });
    await t.login.execute({ url: PAGE, handoff: true }, { callId: 'c1', scope: first.scope });
    expect(t.runner.calls[0]!.args).toMatchObject({ username: 'alice' });
    // A new turn: the earlier attempt does not count.
    t.browser.turnEnded({ conversation: MAIN, turn: 't1' });
    const next = cardScope({ turnId: 't2' });
    await t.login.execute({ url: PAGE, handoff: true }, { callId: 'c1', scope: next.scope });
    expect(t.runner.calls[1]!.args).toMatchObject({ username: 'alice' });
    t.runner.calls.length = 0;
    const after = await t.login.execute({ url: PAGE, handoff: true }, { callId: 'c2', scope: next.scope });
    expect(t.runner.calls).toEqual([{ tool: 'browser_login', args: { url: PAGE, handoff: true } }]);
    expect(after.status).toBe('user_turn');
  });

  it('fills no saved password over plain http (but on this machine), and then lets the user sign in themselves', async () => {
    const t = setup([HANDED_OVER]);
    t.vault.save({ site: 'example.com', username: 'alice', password: 'hunter2!x' });
    const s = cardScope();
    const plain = 'http://accounts.example.com/login';
    const refused = await t.login.execute({ url: plain }, { callId: 'c1', scope: s.scope });
    expect(refused).toMatchObject({ success: false });
    expect(text(refused)).toBe(PLAIN_HTTP);
    expect(t.runner.calls).toEqual([]);
    expect(s.shown).toEqual([]);
    // The refusal counts as an attempt: a handoff now goes to the user.
    await t.login.execute({ url: plain, handoff: true }, { callId: 'c2', scope: s.scope });
    expect(t.runner.calls).toEqual([{ tool: 'browser_login', args: { url: plain, handoff: true } }]);

    const here = setup([SIGNED_IN]);
    here.vault.save({ site: 'localhost', username: 'dev', password: 'local-pass' });
    const local = 'http://localhost:3000/login';
    await here.login.execute({ url: local }, { callId: 'c1', scope: cardScope().scope });
    expect(here.runner.calls[0]!.args).toMatchObject({ site: 'localhost', username: 'dev' });
    expect(fillsPasswordOn('http://127.0.0.1:8080/')).toBe(true);
    expect(fillsPasswordOn('http://[::1]/')).toBe(true);
    expect(fillsPasswordOn('http://192.168.1.10/')).toBe(false);
    expect(fillsPasswordOn('http://localhost.evil.example/')).toBe(false);
  });

  it('lists ids and usernames only', async () => {
    const t = setup();
    const saved = t.vault.save({ site: 'example.com', username: 'alice', password: 'hunter2!x' });
    const outcome = await t.list.execute({ url: PAGE }, { callId: 'c1', scope: cardScope().scope });
    expect(JSON.parse(text(outcome))).toEqual({
      site: 'example.com',
      credentials: [{ id: saved.id, username: 'alice' }],
    });
  });
});

describe('ui_request type credential', () => {
  it('asks for a new password of a saved sign-in and gives the model its id', async () => {
    const t = setup();
    const saved = t.vault.save({ site: 'example.com', username: 'alice', password: 'old-pass' });
    expect(t.request.description).toContain('credential:');
    const s = cardScope();
    const pending = t.request.execute(
      { type: 'credential', url: PAGE, credentialId: saved.id },
      { callId: 'c1', scope: s.scope },
    );
    expect(s.shown[0]).toMatchObject({
      text: 'Update the password for example.com',
      params: { site: 'example.com', username: 'alice', credentialId: saved.id },
    });
    t.cards.answer(MAIN, s.shown[0]!.id, { action: 'save', username: 'alice', password: 'new-pass' });
    expect(JSON.parse(text(await pending))).toMatchObject({ credentialId: saved.id, username: 'alice' });
    expect(t.vault.reveal(saved.id).password).toBe('new-pass');
    expect(t.runner.calls).toEqual([]);
  });
});

describe('the runner client', () => {
  it('lets the host-only login through to the runner, and nothing else it did not list', async () => {
    const written: { t: string; id?: number; tool?: string }[] = [];
    const compose = {
      spawn: (args: string[]) => {
        const child = fakeProcess();
        if (args.some(arg => arg.includes('reap'))) setImmediate(() => child.kill());
        else {
          child.stdout.write(
            `${JSON.stringify({ t: 'ready', tools: [{ name: 'browser_navigate', description: 'Go', inputSchema: {} }] })}\n`,
          );
          child.stdin.setEncoding('utf8').on('data', (chunk: string) => {
            for (const line of chunk.split('\n').filter(Boolean)) {
              const message = JSON.parse(line);
              written.push(message);
              if (message.t === 'call')
                child.stdout.write(
                  `${JSON.stringify({ t: 'result', id: message.id, success: true, content: [{ type: 'text', text: '{}' }] })}\n`,
                );
            }
          });
        }
        return child as ChildProcessWithoutNullStreams;
      },
    };
    const client = new BrowserRunnerClient({ compose: compose as never });
    await client.ready();
    expect(client.tools.map(tool => tool.name)).toEqual(['browser_navigate']);
    expect((await client.call('browser_login', { url: PAGE, handoff: true })).success).toBe(true);
    expect(await client.call('browser_click', {})).toMatchObject({ success: false });
    expect(written.map(message => message.tool)).toEqual(['browser_login']);
    await client.close();
  });
});

describe('the pages', () => {
  function pages(deps: Partial<ConstructorParameters<typeof Pages>[0]>) {
    const h = conversationsHarness([]);
    const pages = new Pages({
      conversations: h.conversations,
      agentName: () => 'Mose',
      model: () => ({}),
      holder: () => 'agent',
      takeover: () => {},
      handBack: () => {},
      sessionActive: () => true,
      log: () => {},
      ...deps,
    });
    const received: ServerMessage[] = [];
    const ws = {
      bufferedBytes: 0,
      onText: (_text: string) => {},
      onBinary: () => {},
      onClose: () => {},
      send: (text: string) => received.push(JSON.parse(text)),
      close: () => {},
    };
    pages.attach(ws as unknown as WebSocketConnection, 'session');
    const send = (message: Record<string, unknown>) => ws.onText(JSON.stringify(message));
    send({ t: 'hello', protocol: 1 });
    received.length = 0;
    return { send, received };
  }

  it('list, save and delete saved sign-ins, never sending a password back', () => {
    const vault = new CredentialVault();
    const p = pages({ credentials: vault });
    p.send({
      t: 'credentials.save',
      requestId: 'r1',
      site: 'https://example.com/',
      username: 'alice',
      password: 'hunter2!x',
    });
    p.send({ t: 'credentials.save', requestId: 'r2', site: 'nope', username: 'bob' });
    p.send({ t: 'credentials.list', requestId: 'r3' });
    const id = vault.list()[0]!.id;
    p.send({ t: 'credentials.delete', requestId: 'r4', id });
    p.send({ t: 'credentials.delete', requestId: 'r5', id });
    expect(p.received).toEqual([
      {
        t: 'credentials.listing',
        requestId: 'r1',
        credentials: [expect.objectContaining({ site: 'example.com', username: 'alice' })],
      },
      { t: 'error', code: 'input', message: 'Enter a password.', requestId: 'r2' },
      { t: 'credentials.listing', requestId: 'r3', credentials: [expect.objectContaining({ id })] },
      { t: 'credentials.listing', requestId: 'r4', credentials: [] },
      { t: 'error', code: 'input', message: 'That saved sign-in no longer exists.', requestId: 'r5' },
    ]);
    expect(JSON.stringify(p.received)).not.toContain('hunter2');
  });

  it("answer a waiting card, and refuse one that has ended with the card's text", async () => {
    const t = setup();
    const p = pages({ requests: t.cards });
    const s = cardScope();
    const pending = t.request.execute(
      { type: 'choice', questions: [{ id: 'q', question: 'Which?', options: [{ id: 'a', label: 'A' }] }] },
      { callId: 'c1', scope: s.scope },
    );
    const itemId = s.shown[0]!.id;
    p.send({ t: 'request.answer', requestId: 'r1', itemId, answer: { answers: { q: { selected: ['a'] } } } });
    await pending;
    p.send({ t: 'request.answer', requestId: 'r2', itemId, answer: { answers: { q: { selected: ['a'] } } } });
    await until(() => p.received.length === 2);
    expect(p.received).toEqual([
      { t: 'request.answered', requestId: 'r1', itemId },
      { t: 'error', code: 'input', message: 'This request was already answered or has ended.', requestId: 'r2' },
    ]);
  });
});
