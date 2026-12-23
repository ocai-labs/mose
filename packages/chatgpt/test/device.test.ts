// The device-code sign-in against a fake OpenAI: the code asked for, the polls (403/404 pending, anything else ends
// it), the grant exchanged at the token endpoint with the device redirect, a timeout, and a cancel.
import { describe, expect, it } from 'vitest';
import { DeviceSignIn, requestDeviceCode } from '../src/auth/device.ts';
import { codexBackend } from '../src/backend.ts';
import { fakeFetch, idToken, json, type Recorded } from './helpers.ts';

const ISSUER = 'https://auth.openai.com';
const USER_CODE = `${ISSUER}/api/accounts/deviceauth/usercode`;
const POLL = `${ISSUER}/api/accounts/deviceauth/token`;
const TOKEN = `${ISSUER}/oauth/token`;

const codeAnswer = () => json(200, { device_auth_id: 'dev-1', user_code: 'ABCD-1234', interval: '5' });
const grant = () => json(200, { authorization_code: 'auth-code', code_challenge: 'ch', code_verifier: 'ver' });
const tokenAnswer = () => json(200, { access_token: 'a', refresh_token: 'r', id_token: idToken(), expires_in: 3600 });

/** OpenAI: a code, then `polls` in turn for each poll, then the token endpoint. */
function openai(polls: (() => Response)[]) {
  let poll = 0;
  return fakeFetch((request: Recorded) => {
    if (request.url === USER_CODE) return codeAnswer();
    if (request.url === POLL) return (polls[poll++] ?? (() => json(404, {})))();
    if (request.url === TOKEN) return tokenAnswer();
    return json(500, {});
  });
}

const noWait = async () => {};

describe('requestDeviceCode', () => {
  it('asks for a code with the client id and points at the page to enter it on', async () => {
    const { fetch, calls } = openai([]);
    const code = await requestDeviceCode(codexBackend, fetch);
    expect(code).toEqual({
      deviceAuthId: 'dev-1',
      userCode: 'ABCD-1234',
      intervalMs: 5500,
      verifyUrl: `${ISSUER}/codex/device`,
    });
    expect(calls[0]!.method).toBe('POST');
    expect(JSON.parse(calls[0]!.body!)).toEqual({ client_id: 'app_EMoamEEZ73f0CkXaXp7hrann' });
  });

  it('says when OpenAI gives no code', async () => {
    const { fetch } = fakeFetch(() => json(404, {}));
    await expect(requestDeviceCode(codexBackend, fetch)).rejects.toMatchObject({ code: 'device-unavailable' });
    const { deviceAuth: _, ...noDevice } = codexBackend;
    await expect(requestDeviceCode(noDevice, fetch)).rejects.toMatchObject({ code: 'device-unavailable' });
  });
});

describe('DeviceSignIn', () => {
  it('polls while the code is not entered, then exchanges the grant', async () => {
    const { fetch, calls } = openai([() => json(403, {}), () => json(404, {}), grant]);
    const waits: number[] = [];
    const signIn = await DeviceSignIn.start(codexBackend, {
      fetch,
      now: () => 0,
      sleep: async ms => {
        waits.push(ms);
      },
    });
    expect(signIn.userCode).toBe('ABCD-1234');
    expect(signIn.verifyUrl).toBe(`${ISSUER}/codex/device`);
    const tokens = await signIn.done;
    expect(tokens).toMatchObject({ accessToken: 'a', refreshToken: 'r', accountId: 'acct-1' });
    expect(waits).toEqual([5500, 5500, 5500]);
    const polls = calls.filter(call => call.url === POLL);
    expect(polls).toHaveLength(3);
    expect(JSON.parse(polls[0]!.body!)).toEqual({ device_auth_id: 'dev-1', user_code: 'ABCD-1234' });
    const exchange = calls.find(call => call.url === TOKEN)!;
    expect(Object.fromEntries(new URLSearchParams(exchange.body))).toEqual({
      grant_type: 'authorization_code',
      code: 'auth-code',
      redirect_uri: `${ISSUER}/deviceauth/callback`,
      client_id: 'app_EMoamEEZ73f0CkXaXp7hrann',
      code_verifier: 'ver',
    });
  });

  it('ends on any other answer', async () => {
    const { fetch } = openai([() => json(500, {})]);
    const signIn = await DeviceSignIn.start(codexBackend, { fetch, sleep: noWait });
    await expect(signIn.done).rejects.toMatchObject({ code: 'exchange-failed' });
  });

  it('gives up after its time', async () => {
    let clock = 0;
    const { fetch } = openai([]);
    const signIn = await DeviceSignIn.start(codexBackend, {
      fetch,
      now: () => clock,
      timeoutMs: 60_000,
      sleep: async ms => {
        clock += ms;
      },
    });
    await expect(signIn.done).rejects.toMatchObject({ code: 'timeout' });
    expect(clock).toBeGreaterThanOrEqual(60_000);
  });

  it('stops polling once cancelled', async () => {
    const { fetch, calls } = openai([]);
    const signIn = await DeviceSignIn.start(codexBackend, { fetch });
    signIn.cancel();
    await expect(signIn.done).rejects.toMatchObject({ code: 'cancelled' });
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(calls.filter(call => call.url === POLL)).toHaveLength(0);
  });
});
