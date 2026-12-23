// Where a ChatGPT sign-in goes and what it is used with. Everything that differs between the two ways to use a ChatGPT
// plan from an app lives here, so the rest of the package does not know which one it runs on:
// - codexBackend (now): the Codex CLI's own sign-in (its public client id, as OpenCode and pi use it) and the ChatGPT
//   backend Codex calls (chatgpt.com/backend-api/codex). Not a published API: it can change without notice.
// - OpenAI's "Sign in with ChatGPT" for open-source apps (developers.openai.com/siwc) would be a second backend later:
//   its own client registration, other scopes, and api.openai.com/v1.
export interface ChatGptBackend {
  /** For logs and errors. */
  readonly name: string;
  /** The OAuth server: {issuer}/oauth/authorize and {issuer}/oauth/token. */
  readonly issuer: string;
  /** A public client (PKCE, no secret). */
  readonly clientId: string;
  readonly scope: string;
  /** Added to the authorize URL as they are. */
  readonly authorizeParams: Readonly<Record<string, string>>;
  /** The sign-in's redirect: http://localhost:{port}{callbackPath}, the only form the client allows. */
  readonly callbackPort: number;
  readonly callbackPath: string;
  /** The Responses API's base: POST {apiBaseUrl}/responses, GET {apiBaseUrl}/models. */
  readonly apiBaseUrl: string;
  /** The model list is per client version: the server lists the models that version can run. */
  readonly clientVersion: string;
  /** The plan's usage limits (GET with the account's token); absent when the backend has none to read. */
  readonly usageUrl?: string;
  /** Dictation: POST a WAV as multipart field `file`, answered with `{ text }`; absent when the backend has none. */
  readonly transcribeUrl?: string;
  /** The device-code sign-in's paths under {issuer}; absent when the backend has none. */
  readonly deviceAuth?: DeviceAuthPaths;
}

/** A device-code sign-in, for a host whose browser cannot come back to localhost:{callbackPort}. */
export interface DeviceAuthPaths {
  /** POST {client_id}: a code for the user to enter. */
  readonly userCodePath: string;
  /** POST {device_auth_id, user_code}: polled until the user has entered the code. */
  readonly tokenPath: string;
  /** The page the user enters the code on. */
  readonly verifyPath: string;
  /** The redirect URI the code is exchanged with ({issuer}{callbackPath}). */
  readonly callbackPath: string;
}

export const codexBackend: ChatGptBackend = {
  name: 'ChatGPT (Codex)',
  issuer: 'https://auth.openai.com',
  clientId: 'app_EMoamEEZ73f0CkXaXp7hrann',
  scope: 'openid profile email offline_access',
  authorizeParams: {
    id_token_add_organizations: 'true',
    codex_cli_simplified_flow: 'true',
    originator: 'mose',
  },
  callbackPort: 1455,
  callbackPath: '/auth/callback',
  apiBaseUrl: 'https://chatgpt.com/backend-api/codex',
  clientVersion: '0.174.0',
  usageUrl: 'https://chatgpt.com/backend-api/wham/usage',
  transcribeUrl: 'https://chatgpt.com/backend-api/transcribe',
  deviceAuth: {
    userCodePath: '/api/accounts/deviceauth/usercode',
    tokenPath: '/api/accounts/deviceauth/token',
    verifyPath: '/codex/device',
    callbackPath: '/deviceauth/callback',
  },
};

/** The redirect URI a sign-in on this backend uses. */
export const redirectUri = (backend: ChatGptBackend) =>
  `http://localhost:${backend.callbackPort}${backend.callbackPath}`;
