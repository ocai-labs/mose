// Settings: the page's general settings, the chat model's list, token usage, the password vault, custom MCP servers,
// and remote access (the AI services and their keys: services.ts). Every request carries a requestId its answer echoes; a host that has not built one
// answers `error` with code 'unavailable'. The host never sends a key or a password back.
import { z } from 'zod';
import { kindsOf, opt, str, tagged } from './shape.ts';

const requestId = str;

/** Settings → Devices → Remote access: serve is Tailscale Serve (devices on the user's tailnet), funnel is Tailscale
 * Funnel (anyone with the link). */
export const RemoteAccessModeSchema = z.enum(['serve', 'funnel']);
export type RemoteAccessMode = z.infer<typeof RemoteAccessModeSchema>;

/**
 * The Tailscale sidecar as the host sees it. state: off, starting, needs-login (loginUrl is Tailscale's sign-in
 * link), connected (dnsName is the machine's name, url the page's address once shared), error (error says why).
 * mode: the saved choice; adminUrl: the admin console link when the tailnet must allow Serve or Funnel first.
 * busy: a change is being applied. unavailable: why the controls are off (e.g. no Docker).
 */
export const RemoteAccessStateSchema = z.object({
  state: z.enum(['off', 'starting', 'needs-login', 'connected', 'error']),
  mode: opt(RemoteAccessModeSchema),
  loginUrl: opt(str),
  dnsName: opt(str),
  url: opt(str),
  adminUrl: opt(str),
  error: opt(str),
  busy: opt(z.boolean()),
  unavailable: opt(str),
});
export type RemoteAccessState = z.infer<typeof RemoteAccessStateSchema>;

export const SearchEngineSchema = z.enum(['duckduckgo', 'google', 'bing', 'custom']);
export type SearchEngine = z.infer<typeof SearchEngineSchema>;

/** The box browser's search engine (searchUrl for custom, %s where the words go) and home page (absent: the new tab
 * page). pending: saved, and the browser gets it when the agent is next idle. */
export const BrowserSettingsSchema = z.object({
  search: SearchEngineSchema,
  searchUrl: opt(str),
  homePage: opt(str),
  pending: opt(z.boolean()),
});
export type BrowserSettings = z.infer<typeof BrowserSettingsSchema>;

/**
 * The host's settings. timeZone (IANA) dates memory and tells the agent the local time; defaultTimeZone is the
 * computer's; custom: the user picked one. avatar: the agent's picture as a data URL.
 */
export const SettingsStateSchema = z.object({
  timeZone: str,
  defaultTimeZone: str,
  custom: z.boolean(),
  avatar: opt(str),
  /** The saved "Allow LAN access" choice. */
  lanAccess: opt(z.boolean()),
  /** What the host listens on now: urls are LAN page addresses; error says why turning it on failed. fixed: the host
   * runs in Docker, whose compose file decides it, so the page cannot switch it. */
  lan: opt(z.object({ listening: z.boolean(), urls: z.array(str), error: opt(str), fixed: opt(z.boolean()) })),
  /** The page's public HTTPS address in effect; publicUrlFrom: 'env' (read-only here) or 'runtime' (the host's own). */
  publicUrl: opt(str),
  publicUrlFrom: opt(z.enum(['env', 'runtime'])),
  /** Absent when this host cannot run the sidecar. */
  remoteAccess: opt(RemoteAccessStateSchema),
  browser: opt(BrowserSettingsSchema),
});
export type SettingsState = z.infer<typeof SettingsStateSchema>;

/** Reasoning effort levels a call may ask for (the AI SDK's `reasoning`); a model offers some of them (ModelOption). */
export const REASONING_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];
export const ReasoningEffortSchema = z.enum(REASONING_EFFORTS);

/** One model a service offers, for a use's picker (services.ts ServiceModel) and models.list. efforts: the reasoning efforts it takes (absent or
 * empty: the page offers none); defaultEffort: the one the service uses when none is asked for. */
export const ModelOptionSchema = z.object({
  model: str,
  displayName: str,
  description: opt(str),
  isDefault: opt(z.boolean()),
  efforts: opt(z.array(ReasoningEffortSchema)),
  defaultEffort: opt(ReasoningEffortSchema),
});
export type ModelOption = z.infer<typeof ModelOptionSchema>;

export const TokenTotalsSchema = z.object({
  input: z.number(),
  cached: z.number(),
  output: z.number(),
  reasoning: z.number(),
  turns: z.number(),
});
export type TokenTotals = z.infer<typeof TokenTotalsSchema>;

/** One limit window of a ChatGPT plan: used share (0–100), its length, and when it resets (epoch seconds). */
export const QuotaWindowSchema = z.object({
  usedPercent: z.number(),
  windowMinutes: z.number(),
  resetsAt: opt(z.number()),
});
export type QuotaWindow = z.infer<typeof QuotaWindowSchema>;

/** A ChatGPT plan's usage limits as the backend last gave them: the 5-hour (primary) and weekly (secondary) windows,
 * the extra credits, and which limit is reached, if any. updatedAt: ISO time they were read. */
export const PlanLimitsSchema = z.object({
  planType: opt(str),
  primary: opt(QuotaWindowSchema),
  secondary: opt(QuotaWindowSchema),
  credits: opt(z.object({ hasCredits: z.boolean(), unlimited: z.boolean(), balance: opt(str) })),
  reachedType: opt(str),
  updatedAt: str,
});
export type PlanLimits = z.infer<typeof PlanLimitsSchema>;

/** Which model: service is the service's id (absent: not known); preset is its preset while it is still connected (the
 * page names it from SERVICE_PRESETS; absent once removed); model is the id the service knows the model by. */
const UsageModelShape = { service: opt(str), preset: opt(str), model: str };

/** One service's model within a use: its tokens and turns. */
export const UsageModelTotalsSchema = TokenTotalsSchema.extend(UsageModelShape);
export type UsageModelTotals = z.infer<typeof UsageModelTotalsSchema>;

/** One use's tokens and turns (a turn counts once per use it called), and the same by service and model, most tokens
 * first. */
export const UseTotalsSchema = TokenTotalsSchema.extend({ models: z.array(UsageModelTotalsSchema) });
export type UseTotals = z.infer<typeof UseTotalsSchema>;

/** Speech input: ms is the audio transcribed, count the utterances (failed ones are not counted); also by service and
 * model, most audio first. */
export const SpeechTotalsSchema = z.object({
  ms: z.number(),
  count: z.number(),
  models: z.array(z.object({ ...UsageModelShape, ms: z.number(), count: z.number() })),
});
export type SpeechTotals = z.infer<typeof SpeechTotalsSchema>;

/** One window's usage by use. unclassified: tokens recorded before uses were (they leave with the 7 days). */
export const UsageByUseSchema = z.object({
  chat: UseTotalsSchema,
  browser: UseTotalsSchema,
  background: UseTotalsSchema,
  unclassified: TokenTotalsSchema,
  stt: SpeechTotalsSchema,
});
export type UsageByUse = z.infer<typeof UsageByUseSchema>;

/** This app's token use, maintenance turns included; today starts at local midnight. limits: the ChatGPT plan's,
 * only while a ChatGPT account is signed in and its limits could be read. byUse: the same windows by use (chat,
 * browser, background, speech input), then by service and model; absent from a host that does not keep them. */
export const UsageStateSchema = z.object({
  tokens: z.object({ last5h: TokenTotalsSchema, today: TokenTotalsSchema, last7d: TokenTotalsSchema }),
  limits: opt(PlanLimitsSchema),
  byUse: opt(z.object({ last5h: UsageByUseSchema, today: UsageByUseSchema, last7d: UsageByUseSchema })),
});
export type UsageState = z.infer<typeof UsageStateSchema>;

/** A saved sign-in as Settings → Passwords lists it; the password never leaves the host. */
export const CredentialEntrySchema = z.object({
  id: str,
  site: str,
  username: str,
  createdAt: str,
  updatedAt: str,
  lastUsedAt: opt(str),
});
export type CredentialEntry = z.infer<typeof CredentialEntrySchema>;

/** working: the agent can use it; off: turned off here; starting: still connecting; error: it does not answer. A
 * newer host may send other values, which pages show like error. */
export const ConnectorStateSchema = z.enum(['working', 'off', 'starting', 'error']);
export type ConnectorState = z.infer<typeof ConnectorStateSchema>;

/** A custom MCP server. state: a ConnectorState as a string; detail: its address's host, or what went wrong. */
export const ConnectorSchema = z.object({
  id: str,
  name: str,
  state: str,
  description: opt(str),
  /** The logo as a same-origin path; absent when there is none. */
  icon: opt(str),
  detail: opt(str),
});
export type Connector = z.infer<typeof ConnectorSchema>;

/** The most custom MCP servers one host keeps (the host refuses another; the page only greys out Add); each is
 * reached at an https address. */
export const MAX_CONNECTORS = 20;

export const ConnectorsStateSchema = z.object({ servers: z.array(ConnectorSchema), updatedAt: str });
export type ConnectorsState = z.infer<typeof ConnectorsStateSchema>;

const remoteAccessCommand = <T extends string>(t: T) => tagged(t, { requestId });

/** This computer, where a key may go over plain http. */
const LOCAL_HOST = /^(localhost|[\w-]+\.localhost|127(\.\d{1,3}){3}|\[::1\])$/i;

/** Whether a service's key may be sent to this address: https, or plain http only on this computer (localhost), so a
 * key never crosses the network in the clear. The page checks it before sending, the host again. */
export function keyAddressOk(baseUrl: string): boolean {
  try {
    const url = new URL(baseUrl.trim());
    return url.protocol === 'https:' || (url.protocol === 'http:' && LOCAL_HOST.test(url.hostname));
  } catch {
    return false;
  }
}

export const settingsClientMessages = [
  tagged('settings.get', { requestId }),
  /** Only the fields given change; null goes back to the default (the computer's zone, the stock avatar, the new tab
   * page). The host checks the avatar image and the addresses. */
  tagged('settings.set', {
    requestId,
    timeZone: opt(str.nullable()),
    avatar: opt(str.nullable()),
    lanAccess: opt(z.boolean()),
    browser: opt(z.object({ search: opt(SearchEngineSchema), searchUrl: opt(str), homePage: opt(str.nullable()) })),
  }),
  /** The chat use's service's chat models (services.ts); answers models.listing. */
  tagged('models.list', { requestId }),
  tagged('usage.get', { requestId }),
  /** Settings → Passwords; each answers credentials.listing. save without id adds one (site and password required);
   * with id it changes the username, and the password when one is given. */
  tagged('credentials.list', { requestId }),
  tagged('credentials.save', {
    requestId,
    id: opt(str.max(64)),
    site: opt(str.max(2048)),
    username: str.max(512),
    password: opt(str.max(1024)),
  }),
  tagged('credentials.delete', { requestId, id: str.min(1).max(64) }),
  /** Settings → Connectors (custom MCP servers); each answers connectors.state. addServer: url is https only; the host
   * refuses one past MAX_CONNECTORS. */
  tagged('connectors.get', { requestId }),
  tagged('connectors.addServer', { requestId, name: str.min(1).max(60), url: z.url({ protocol: /^https$/ }).max(512) }),
  tagged('connectors.setEnabled', { requestId, id: str.min(1).max(64), enabled: z.boolean() }),
  tagged('connectors.removeServer', { requestId, id: str.min(1).max(64) }),
  /** Settings → Devices → Remote access. turnOn starts the sidecar (it then needs a sign-in), turnOff stops sharing and
   * the container, signOut also forgets the machine; share picks who may open the page (sent again: Try again). Each
   * answers settings.saved; the state follows in `settings`. */
  remoteAccessCommand('remoteAccess.turnOn'),
  remoteAccessCommand('remoteAccess.turnOff'),
  remoteAccessCommand('remoteAccess.signOut'),
  tagged('remoteAccess.share', { requestId, mode: RemoteAccessModeSchema }),
] as const;

export const settingsServerMessages = [
  /** The answer to settings.get; also sent to every page whenever the settings change (then without requestId). */
  SettingsStateSchema.extend({ t: z.literal('settings'), requestId: opt(str) }),
  tagged('settings.saved', { requestId }),
  tagged('models.listing', { requestId, models: z.array(ModelOptionSchema) }),
  UsageStateSchema.extend({ t: z.literal('usage'), requestId }),
  /** Every saved sign-in, by site then username. */
  tagged('credentials.listing', { requestId, credentials: z.array(CredentialEntrySchema) }),
  ConnectorsStateSchema.extend({ t: z.literal('connectors.state'), requestId }),
] as const;

export const SETTINGS_KINDS = kindsOf(settingsClientMessages);
