// Settings → AI services → ChatGPT without OpenAI: a sign-in finished by a pasted address against a fake token
// endpoint, the tokens kept in chatgpt.json and never in what a page sees, and the `chatgpt` service running on the
// account (added by a sign-in, marked signed-out by a sign-out, which blocks Send again, a token refresh not counted as
// a change, removed by signing out). Also a sign-in with a code (device) against a fake OpenAI, and the plan's usage
// limits read at most once a minute.
import { mkdtempSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ServerMessage } from '@mose/protocol';
import { describe, expect, it, vi } from 'vitest';
import { ChatGptAccount, ChatGptRefusal } from '../../src/model/chatgpt-account.ts';
import { Providers, ServiceRefusal } from '../../src/model/providers.ts';
import { PageDomains } from '../../src/server/page-domains.ts';

const jwt = (claims: Record<string, unknown>) => `e30.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig`;
const ID_TOKEN = jwt({
  email: 'ada@example.com',
  'https://api.openai.com/auth': { chatgpt_account_id: 'acct-1', chatgpt_plan_type: 'plus' },
});
const ACCESS = 'access-token-0123456789';
const REFRESH = 'refresh-token-0123456789';
const CHATGPT = 'https://chatgpt.com/backend-api/codex';

const freePort = () =>
  new Promise<number>(resolve => {
    const server = createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });

/** OpenAI's token endpoint: answers the code (and refreshes) with `answer`. */
function tokenEndpoint(
  answer: () => Response = () =>
    Response.json({ access_token: ACCESS, refresh_token: REFRESH, id_token: ID_TOKEN, expires_in: 3600 }),
) {
  const forms: Record<string, string>[] = [];
  const fetcher = (async (_url: string, init?: RequestInit) => {
    forms.push(Object.fromEntries(new URLSearchParams(String(init?.body))));
    return answer();
  }) as unknown as typeof fetch;
  return { fetcher, forms };
}

async function account(fetcher: typeof fetch, now = () => 0) {
  const dir = mkdtempSync(join(tmpdir(), 'mose-chatgpt-'));
  const logs: string[] = [];
  const chatgpt = new ChatGptAccount({
    file: join(dir, 'chatgpt.json'),
    log: line => logs.push(line),
    fetch: fetcher,
    now,
    callbackPort: await freePort(),
    deviceSleep: () => new Promise(resolve => setTimeout(resolve, 1)),
  });
  return { chatgpt, dir, logs, file: join(dir, 'chatgpt.json') };
}

/** Starts a sign-in and pastes the address OpenAI would send the browser to. */
async function signIn(chatgpt: ChatGptAccount) {
  await chatgpt.startSignIn();
  const state = new URL(chatgpt.state().signIn!.url).searchParams.get('state');
  await chatgpt.paste(`http://localhost:1455/auth/callback?code=the-code&state=${state}`);
}

describe('ChatGptAccount', () => {
  it('signs in by a pasted address and shows only the email and plan', async () => {
    const { fetcher, forms } = tokenEndpoint();
    const { chatgpt, file, logs } = await account(fetcher);
    const changes: unknown[] = [];
    chatgpt.subscribe(() => changes.push(chatgpt.state()));

    await chatgpt.startSignIn();
    const started = chatgpt.state();
    expect(started.signIn?.listening).toBe(true);
    expect(new URL(started.signIn!.url).origin).toBe('https://auth.openai.com');

    await expect(chatgpt.paste('?code=x&state=not-this-one')).rejects.toThrow(ChatGptRefusal);
    expect(chatgpt.state().signIn).toBeDefined();

    const state = new URL(started.signIn!.url).searchParams.get('state');
    await chatgpt.paste(`?code=the-code&state=${state}`);
    expect(forms[0]).toMatchObject({ grant_type: 'authorization_code', code: 'the-code' });
    expect(chatgpt.signedIn).toBe(true);
    expect(chatgpt.state()).toEqual({ account: { email: 'ada@example.com', planType: 'plus' } });
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ accessToken: ACCESS, refreshToken: REFRESH });
    expect(chatgpt.secrets()).toEqual(expect.arrayContaining([ACCESS, REFRESH]));

    const seen = JSON.stringify([changes, logs]);
    expect(seen).not.toContain(ACCESS);
    expect(seen).not.toContain(REFRESH);
    expect(logs.join('\n')).not.toContain('ada@example.com');
  });

  it('reads the sign-in back after a restart and forgets it on sign-out', async () => {
    const { fetcher } = tokenEndpoint();
    const { chatgpt, file, logs } = await account(fetcher);
    await signIn(chatgpt);
    const again = new ChatGptAccount({ file, log: () => {} });
    expect(again.state().account?.planType).toBe('plus');

    chatgpt.signOut();
    expect(chatgpt.state()).toEqual({});
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({});
    expect(logs.join('\n')).toContain('Signed out');
  });

  it('says the sign-in ended when OpenAI refuses the refresh', async () => {
    let refused = false;
    const { fetcher } = tokenEndpoint(() =>
      refused
        ? Response.json({ error: 'invalid_grant' }, { status: 400 })
        : Response.json({ access_token: ACCESS, refresh_token: REFRESH, id_token: ID_TOKEN, expires_in: 1 }),
    );
    const { chatgpt } = await account(fetcher);
    await signIn(chatgpt);
    refused = true;
    await expect(chatgpt.session.credentials()).rejects.toMatchObject({ code: 'expired' });
    expect(chatgpt.state()).toEqual({ error: 'expired' });
  });

  it('records why a sign-in failed', async () => {
    const { fetcher } = tokenEndpoint(() => Response.json({ error: 'invalid_grant' }, { status: 400 }));
    const { chatgpt } = await account(fetcher);
    await chatgpt.startSignIn();
    const state = new URL(chatgpt.state().signIn!.url).searchParams.get('state');
    await chatgpt.paste(`?code=x&state=${state}`);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(chatgpt.state()).toEqual({ error: 'exchange-failed' });
  });

  it('cancels a sign-in under way when another starts, and frees its port', async () => {
    const { chatgpt } = await account(tokenEndpoint().fetcher);
    await chatgpt.startSignIn();
    const first = chatgpt.state().signIn!.url;
    await chatgpt.startSignIn();
    const second = chatgpt.state().signIn!;
    expect(second.url).not.toBe(first);
    expect(second.listening).toBe(true);
    chatgpt.cancel();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(chatgpt.state()).toEqual({});
  });
});

const DEVICE = 'https://auth.openai.com/api/accounts/deviceauth';
const USAGE = 'https://chatgpt.com/backend-api/wham/usage';
const tokenAnswer = () =>
  Response.json({ access_token: ACCESS, refresh_token: REFRESH, id_token: ID_TOKEN, expires_in: 3600 });

/** OpenAI with a device sign-in: a code, `pending` polls before the code is entered, the token endpoint, and the
 * usage limits (`usage` answers each read). */
function openai(options: { pending?: number; usage?: () => Response } = {}) {
  let polls = 0;
  const urls: string[] = [];
  const fetcher = (async (input: string) => {
    const url = String(input);
    urls.push(url);
    if (url === `${DEVICE}/usercode`)
      return Response.json({ device_auth_id: 'd1', user_code: 'ABCD-1234', interval: 1 });
    if (url === `${DEVICE}/token`)
      return polls++ < (options.pending ?? 0)
        ? new Response('', { status: 404 })
        : Response.json({ authorization_code: 'c', code_challenge: 'x', code_verifier: 'v' });
    if (url === USAGE) return options.usage?.() ?? Response.json({});
    return tokenAnswer();
  }) as unknown as typeof fetch;
  return { fetcher, urls };
}

describe('a sign-in with a code', () => {
  it('shows the code and the page to enter it on, and signs in once it is entered', async () => {
    const { fetcher } = openai({ pending: 2 });
    const { chatgpt, logs } = await account(fetcher);
    const changes: unknown[] = [];
    chatgpt.subscribe(() => changes.push(chatgpt.state()));
    await chatgpt.startSignIn('device');
    expect(changes[0]).toEqual({
      signIn: {
        url: 'https://auth.openai.com/codex/device',
        listening: false,
        userCode: 'ABCD-1234',
        verifyUrl: 'https://auth.openai.com/codex/device',
      },
    });
    await expect(chatgpt.paste('?code=x&state=y')).rejects.toThrow(ChatGptRefusal);
    await vi.waitFor(() => expect(chatgpt.signedIn).toBe(true));
    expect(chatgpt.state()).toEqual({ account: { email: 'ada@example.com', planType: 'plus' } });
    expect(JSON.stringify([changes, logs])).not.toContain(ACCESS);
  });

  it('says when OpenAI gives no code, and a browser sign-in replaces a device one', async () => {
    const { chatgpt } = await account((async () => new Response('', { status: 404 })) as unknown as typeof fetch);
    await chatgpt.startSignIn('device');
    expect(chatgpt.state()).toEqual({ error: 'device-unavailable' });

    const { chatgpt: other } = await account(openai({ pending: 1_000_000 }).fetcher);
    await other.startSignIn('device');
    expect(other.state().signIn?.userCode).toBe('ABCD-1234');
    await other.startSignIn();
    expect(other.state().signIn?.userCode).toBeUndefined();
    expect(other.state().signIn?.listening).toBe(true);
    other.cancel();
  });
});

describe("the plan's usage limits", () => {
  const limits = {
    plan_type: 'pro',
    rate_limit: { primary_window: { used_percent: 30, limit_window_seconds: 18_000, reset_at: 1_800_000_000 } },
  };

  it('reads them as the account, at most once a minute, and none when signed out', async () => {
    let clock = 0;
    const { fetcher, urls } = openai({ usage: () => Response.json(limits) });
    const { chatgpt } = await account(fetcher, () => clock);
    expect(await chatgpt.planLimits()).toBeUndefined();
    await signIn(chatgpt);
    const [first, second] = await Promise.all([chatgpt.planLimits(), chatgpt.planLimits()]);
    expect(first).toMatchObject({ planType: 'pro', primary: { usedPercent: 30, windowMinutes: 300 } });
    expect(second).toEqual(first);
    clock = 30_000;
    await chatgpt.planLimits();
    expect(urls.filter(url => url === USAGE)).toHaveLength(1);
    clock = 61_000;
    await chatgpt.planLimits();
    expect(urls.filter(url => url === USAGE)).toHaveLength(2);
    chatgpt.signOut();
    expect(await chatgpt.planLimits()).toBeUndefined();
  });

  it('join the usage answer while signed in', async () => {
    const { fetcher } = openai({ usage: () => Response.json(limits) });
    const { chatgpt } = await account(fetcher);
    const store = new Providers({
      file: join(mkdtempSync(join(tmpdir(), 'mose-services-')), 'services.json'),
      chatgpt,
      log: () => {},
    });
    const replies: ServerMessage[] = [];
    const io = {
      reply: (_page: null, message: ServerMessage) => replies.push(message),
      notYet() {},
      conversationId: () => 'main',
    };
    const totals = { input: 0, cached: 0, output: 0, reasoning: 0, turns: 0 };
    const handlers = new PageDomains(
      { providers: store, usage: () => ({ tokens: { last5h: totals, today: totals, last7d: totals } }) },
      io,
    ).handlers();
    await handlers['usage.get'](null, { t: 'usage.get', requestId: 'u1' });
    expect(replies.at(-1)).not.toHaveProperty('limits');
    await signIn(chatgpt);
    await handlers['usage.get'](null, { t: 'usage.get', requestId: 'u2' });
    expect(replies.at(-1)).toMatchObject({ t: 'usage', requestId: 'u2', limits: { planType: 'pro' } });
  });

  it('leaves them out when they cannot be read, and logs no token', async () => {
    const { fetcher } = openai({ usage: () => new Response(ACCESS, { status: 500 }) });
    const { chatgpt, logs } = await account(fetcher);
    await signIn(chatgpt);
    expect(await chatgpt.planLimits()).toBeUndefined();
    expect(logs.join('\n')).toContain('HTTP 500');
    expect(logs.join('\n')).not.toContain(ACCESS);
  });
});

describe('the chatgpt service', () => {
  const providers = (chatgpt: ChatGptAccount) => {
    const file = join(mkdtempSync(join(tmpdir(), 'mose-services-')), 'services.json');
    return { store: new Providers({ file, chatgpt, log: () => {} }), file };
  };

  it('is added by a sign-in, chatting on the default model when chat had none, and never by services.add', async () => {
    const { chatgpt } = await account(tokenEndpoint().fetcher);
    const { store, file } = providers(chatgpt);
    expect(store.state()).toEqual({ services: [], uses: {} });
    expect(() => store.add({ preset: 'chatgpt', baseUrl: CHATGPT })).toThrow(ServiceRefusal);

    await signIn(chatgpt);
    expect(store.state()).toEqual({
      services: [{ id: 'chatgpt', preset: 'chatgpt', baseUrl: CHATGPT, can: ['chat', 'stt'] }],
      uses: { chat: { service: 'chatgpt', model: 'gpt-6.2-sol' } },
    });
    expect(JSON.parse(readFileSync(file, 'utf8')).services).toEqual([{ id: 'chatgpt', preset: 'chatgpt' }]);
    expect(store.chat()?.id).toBe('gpt-6.2-sol');
    expect(store.chat()?.tools).toHaveProperty('web_search');
    expect(store.secrets()).toEqual([]);
    store.setUse('browser', { service: 'chatgpt', model: 'gpt-5.6-luna' });
    store.setUse('stt', { service: 'chatgpt', model: 'chatgpt-dictation' });
    expect(store.browser()?.tools).toBeUndefined();
    expect(store.sttService()).toEqual({
      kind: 'chatgpt',
      id: 'chatgpt',
      baseUrl: CHATGPT,
      model: 'chatgpt-dictation',
    });
    // A second host start reads it back.
    expect(new Providers({ file, chatgpt, log: () => {} }).state()).toEqual(store.state());
  });

  it('is marked signed-out after a sign-out, blocking Send, until the next sign-in, but not on new tokens', async () => {
    const { chatgpt } = await account(tokenEndpoint().fetcher);
    await signIn(chatgpt);
    const { store } = providers(chatgpt);
    // Signed in before services.json knew of it: it is one of the services, chat stays as it was.
    expect(store.state().services.map(service => service.id)).toEqual(['chatgpt']);
    expect(store.chat()).toBeUndefined();
    store.setUse('chat', { service: 'chatgpt', model: 'gpt-6.2-sol', effort: 'high' });
    let changes = 0;
    store.subscribe(() => changes++);

    await chatgpt.session.credentials(true);
    expect(changes).toBe(0);

    chatgpt.signOut();
    expect(store.chat()).toBeUndefined();
    expect(store.state().services[0]?.problem).toBe('signed-out');
    expect(() => store.setUse('background', { service: 'chatgpt', model: 'gpt-6.2-sol' })).toThrow(/Sign in/);
    expect(changes).toBe(1);

    await signIn(chatgpt);
    expect(store.chat()?.id).toBe('gpt-6.2-sol');
    expect(store.state().uses.chat).toEqual({ service: 'chatgpt', model: 'gpt-6.2-sol', effort: 'high' });
    expect(store.state().services[0]).not.toHaveProperty('problem');
    expect(changes).toBe(2);
  });

  it('signs out when it is removed, and the uses on it become empty', async () => {
    const { chatgpt } = await account(tokenEndpoint().fetcher);
    const { store } = providers(chatgpt);
    await signIn(chatgpt);
    store.remove('chatgpt');
    expect(chatgpt.signedIn).toBe(false);
    expect(store.state()).toEqual({ services: [], uses: {} });
    expect(store.chat()).toBeUndefined();
  });

  it("lists the account's models and its dictation, for the pickers", async () => {
    const { chatgpt } = await account((async (url: string) =>
      String(url).startsWith(CHATGPT)
        ? Response.json({
            models: [
              {
                slug: 'gpt-x',
                display_name: 'GPT-X',
                visibility: 'list',
                supported_reasoning_levels: ['low', 'high', 'turbo'],
                default_reasoning_level: 'high',
              },
            ],
          })
        : Response.json({
            access_token: ACCESS,
            refresh_token: REFRESH,
            id_token: ID_TOKEN,
            expires_in: 3600,
          })) as unknown as typeof fetch);
    const { store } = providers(chatgpt);
    expect(await store.listModels({ preset: 'chatgpt', baseUrl: CHATGPT })).toEqual({
      models: [],
      error: 'Sign in to ChatGPT first.',
    });
    await signIn(chatgpt);
    const gptX = { model: 'gpt-x', displayName: 'GPT-X', efforts: ['low', 'high'], defaultEffort: 'high' };
    const models = [
      { ...gptX, can: 'chat' },
      { model: 'chatgpt-dictation', displayName: 'ChatGPT dictation', can: 'stt' },
    ];
    expect(await store.listModels({ preset: 'chatgpt', baseUrl: CHATGPT })).toEqual({ models });
    expect(await store.listModels({ id: 'chatgpt' })).toEqual({ models });
    store.setUse('chat', { service: 'chatgpt', model: 'gpt-x' });
    expect(await store.models()).toEqual([gptX]);
  });

  it('reads the model list once for ten minutes, and again after a sign-out', async () => {
    let now = 0;
    let lists = 0;
    const { chatgpt } = await account(
      (async (url: string) => {
        if (!String(url).startsWith(CHATGPT))
          return Response.json({ access_token: ACCESS, refresh_token: REFRESH, id_token: ID_TOKEN, expires_in: 3600 });
        lists++;
        return Response.json({ models: [{ slug: `gpt-${lists}`, visibility: 'list' }] });
      }) as unknown as typeof fetch,
      () => now,
    );
    await signIn(chatgpt);
    expect((await chatgpt.models())[0]?.id).toBe('gpt-1');
    now = 9 * 60_000;
    expect((await chatgpt.models())[0]?.id).toBe('gpt-1');
    now = 11 * 60_000;
    expect((await chatgpt.models())[0]?.id).toBe('gpt-2');
    chatgpt.signOut();
    await signIn(chatgpt);
    expect((await chatgpt.models())[0]?.id).toBe('gpt-3');
  });
});
