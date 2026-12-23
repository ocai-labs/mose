// Settings → AI services → ChatGPT on the mock host (mock-domains.ts): a sign-in whose "OpenAI page" is a page of this mock
// (/dev/chatgpt-sign-in), which comes back to /dev/chatgpt-callback like the real browser does to the host's port
// 1455; its address can also be pasted. A sign-in with a code shows MOCK-CODE and /dev/chatgpt-device, where entering
// it signs in (as the host's poll would see). chatgpt.state follows hello and is broadcast on each change. No OpenAI
// request is made. It starts signed in, as the AI services design does. Fictional data only. Dev only.
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ChatGptState, ServerMessage } from '@mose/protocol';
import { broadcast, type Client } from './mock-chat.ts';
import type { MockDomain } from './mock-domains.ts';

let state: ChatGptState = { account: { email: 'ada@example.com', planType: 'plus' } };
/** The sign-in under way: its state value, which a callback or a paste must carry. */
let pending: string | undefined;

/** Whether the mock account is signed in, for the `chatgpt` service (mock-services.ts) and the plan's limits. */
export const chatgptSignedIn = () => state.account !== undefined;

const listeners: (() => void)[] = [];
/** Called after each sign-in and sign-out (mock-services.ts adds or marks the `chatgpt` service). */
export const onChatGptChange = (listener: () => void) => listeners.push(listener);

const stateMessage = (requestId?: string): ServerMessage => ({
  t: 'chatgpt.state',
  ...(requestId ? { requestId } : {}),
  ...state,
});
function changed() {
  broadcast(stateMessage());
  for (const listener of listeners) listener();
}

/** Signs out, as removing the `chatgpt` service does. */
export function chatgptSignOut() {
  pending = undefined;
  state = {};
  changed();
}
const refuse = (client: Client, message: string, requestId: string) =>
  client.send({ t: 'error', code: 'input', message, requestId });

/** The code a device sign-in shows. */
const DEVICE_CODE = 'MOCK-CODE';

function signedIn() {
  pending = undefined;
  state = { account: { email: 'ada@example.com', planType: 'plus' } };
  changed();
}

/** A code with this sign-in's state signs in; true when it did. */
function finish(address: string): boolean {
  const query = new URL(address.trim(), 'http://localhost/').searchParams;
  if (!pending || !query.get('code') || query.get('state') !== pending) return false;
  signedIn();
  return true;
}

/** OpenAI's page for a device code: the form, then (with the code entered) the result. */
function devicePage(url: URL): string {
  const code = url.searchParams.get('code');
  if (code === null)
    return page(
      '<h1>Enter your code (mock)</h1><form><input name="code" autofocus style="font:inherit;padding:.4rem"> <button>Continue</button></form>',
    );
  if (code.trim().toUpperCase() !== DEVICE_CODE || !state.signIn?.userCode)
    return page('<h1>That code is not valid</h1>');
  signedIn();
  return page('<h1>Signed in to ChatGPT</h1><p>You can close this tab.</p>');
}

const page = (body: string) =>
  `<!doctype html><meta charset="utf-8"><title>Mock ChatGPT sign-in</title><body style="font:16px system-ui;margin:4rem auto;max-width:28rem;text-align:center">${body}</body>`;

function http(request: IncomingMessage, response: ServerResponse): boolean {
  const url = new URL(request.url ?? '/', 'http://localhost/');
  if (url.pathname === '/dev/chatgpt-sign-in') {
    const back = `/dev/chatgpt-callback?code=mock-code&state=${encodeURIComponent(url.searchParams.get('state') ?? '')}`;
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(page(`<h1>Sign in to ChatGPT (mock)</h1><p><a href="${back}">Continue as ada@example.com</a></p>`));
    return true;
  }
  if (url.pathname === '/dev/chatgpt-device') {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(devicePage(url));
    return true;
  }
  if (url.pathname === '/dev/chatgpt-callback') {
    const ok = finish(url.search);
    response.writeHead(ok ? 200 : 400, { 'content-type': 'text/html; charset=utf-8' });
    response.end(page(ok ? '<h1>Signed in to ChatGPT</h1><p>You can close this tab.</p>' : '<h1>Not signed in</h1>'));
    return true;
  }
  return false;
}

export const chatgpt: MockDomain = {
  hello: client => client.send(stateMessage()),
  http,
  handlers: {
    'chatgpt.get': (client, message) => client.send(stateMessage(message.requestId)),
    'chatgpt.signIn': (client, message) => {
      pending = randomUUID();
      const verifyUrl = '/dev/chatgpt-device';
      state =
        message.method === 'device'
          ? { signIn: { url: verifyUrl, listening: false, userCode: DEVICE_CODE, verifyUrl } }
          : { signIn: { url: `/dev/chatgpt-sign-in?state=${pending}`, listening: true } };
      client.send(stateMessage(message.requestId));
      changed();
    },
    'chatgpt.paste': (client, message) => {
      if (!pending) return refuse(client, 'No sign-in is under way. Start one first.', message.requestId);
      if (state.signIn?.userCode)
        return refuse(
          client,
          'This sign-in uses a code: enter it on OpenAI’s page, and Mose finishes by itself.',
          message.requestId,
        );
      if (!finish(message.url))
        return refuse(
          client,
          'That address is from another sign-in. Start again and paste the address this one ends on.',
          message.requestId,
        );
      client.send(stateMessage(message.requestId));
    },
    'chatgpt.cancel': (client, message) => {
      pending = undefined;
      state = state.account ? { account: state.account } : {};
      client.send(stateMessage(message.requestId));
      changed();
    },
    'chatgpt.signOut': (client, message) => {
      pending = undefined;
      state = {};
      client.send(stateMessage(message.requestId));
      changed();
    },
  },
};
