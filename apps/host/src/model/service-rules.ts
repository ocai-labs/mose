// The rules every saved service (Settings → AI services, providers.ts) is held to, whatever the page did:
//
// - Only the preset, the address, the models and the key's last 4 characters ever reach a page or a log.
// - A key goes only to an https address (plain http only on this computer: keyAddressOk).
// - A saved key stays with the address it was saved for: a change of address needs a new key, and listing another
//   address's models sends none. A keyless preset (Ollama, LM Studio, a local speech service) never gets one.
// - A service on this computer (or a keyless preset) may have no key; any other needs one.
// The checks here are pure; providers.ts, service-changes.ts and services-file.ts apply them.
import {
  type Capability,
  keyAddressOk,
  REASONING_EFFORTS,
  type ReasoningEffort,
  type ServicePreset,
  type ServicePresetId,
  servicePresetOf,
} from '@mose/protocol';

/** A change or a request the user should read about (a missing key, a bad address); the page shows its text. */
export class ServiceRefusal extends Error {}

/** A saved service: its preset, address and key; can only for custom (what the user ticked). The ChatGPT sign-in is
 * always `{ id: 'chatgpt', preset: 'chatgpt' }`, at the preset's fixed address, with no key. */
export interface SavedService {
  id: string;
  preset: ServicePresetId;
  baseUrl: string;
  apiKey?: string;
  can?: Capability[];
}

/** The ChatGPT sign-in's service id (there is only ever one). */
export const CHATGPT_SERVICE = 'chatgpt';

export const presetOf = (id: unknown): ServicePreset | undefined =>
  typeof id === 'string' ? servicePresetOf(id) : undefined;
/** A preset that runs on a signed-in account (ChatGPT): no key, a fixed address. */
export const onAccount = (preset: ServicePreset | undefined) => preset !== undefined && 'account' in preset;
/** A preset that never gets a key: a service on this computer, or an account. */
export const keylessPreset = (preset: ServicePreset | undefined) =>
  preset !== undefined && ('keyless' in preset || 'account' in preset);

export const CHATGPT_BASE_URL = servicePresetOf('chatgpt')!.baseUrl;
export const GATEWAY_BASE_URL = servicePresetOf('gateway')!.baseUrl;

/** Trimmed, trailing slashes dropped: two addresses are the same when these are equal. */
export const normalBaseUrl = (value: string) => value.trim().replace(/\/+$/, '');

/** http(s) with no user, password, query or fragment, and a preset's placeholder filled in. */
export function validBaseUrl(value: string): boolean {
  if (value.length > 512 || /\s/.test(value) || /YOUR-RESOURCE/i.test(value)) return false;
  try {
    const url = new URL(value);
    return /^https?:$/.test(url.protocol) && !url.username && !url.password && !url.search && !url.hash;
  } catch {
    return false;
  }
}

/** This computer: where a service may run without a key (localhost, the loopback addresses, and Docker's name for the
 * computer the container runs on). */
const THIS_COMPUTER = /^(localhost|[\w-]+\.localhost|127(\.\d{1,3}){3}|\[::1\]|host\.docker\.internal)$/i;
export function onThisComputer(baseUrl: string): boolean {
  try {
    return THIS_COMPUTER.test(new URL(baseUrl).hostname);
  } catch {
    return false;
  }
}

export const validEffort = (value: unknown): value is ReasoningEffort =>
  (REASONING_EFFORTS as readonly unknown[]).includes(value);
/** The efforts a Gateway model tagged `reasoning` is offered (the Gateway maps them to the model's provider). */
export const GATEWAY_EFFORTS: ReasoningEffort[] = ['low', 'medium', 'high'];

export const validModel = (value: string): boolean => /^[\w.:/@+-]{1,128}$/.test(value);
export const validKey = (value: string) => value.length >= 8 && value.length <= 512 && /^[\x21-\x7e]+$/.test(value);
export const validServiceId = (value: unknown): value is string =>
  typeof value === 'string' && /^[\w-]{1,64}$/.test(value);

const KEY_OVER_HTTPS = 'A key goes only to an https address (http only on localhost).';

/**
 * The key a service is saved with: none for a keyless preset (not even one sent); a new one only for an address it
 * may travel to; else the saved key, only when the address (normalised) is the saved one; else none on this computer.
 * Throws a ServiceRefusal when the service needs a key it does not get.
 */
export function keyToSave(
  isKeyless: boolean,
  saved: { baseUrl: string; apiKey?: string | undefined } | undefined,
  baseUrl: string,
  apiKey: string | undefined,
): string | undefined {
  if (isKeyless) return undefined;
  const typed = apiKey?.trim();
  if (typed) {
    if (!keyAddressOk(baseUrl)) throw new ServiceRefusal(KEY_OVER_HTTPS);
    if (!validKey(typed)) throw new ServiceRefusal('That API key has characters a key cannot have.');
    return typed;
  }
  if (saved?.apiKey && normalBaseUrl(saved.baseUrl) === baseUrl) return saved.apiKey;
  if (onThisComputer(baseUrl)) return undefined;
  throw new ServiceRefusal('Enter the API key for this service.');
}

/** The key a model list for an address not saved yet is read with: the one sent, for an address it may travel to;
 * else none. */
export function keyForListing(baseUrl: string, apiKey?: string): string | undefined {
  const typed = apiKey?.trim();
  if (!typed) return undefined;
  if (!keyAddressOk(baseUrl)) throw new ServiceRefusal(KEY_OVER_HTTPS);
  return typed;
}

/** What a service can do: its preset's, or for custom what the user ticked. */
export function capabilitiesOf(service: Pick<SavedService, 'preset' | 'can'>): Capability[] {
  const preset = presetOf(service.preset);
  if (!preset) return [];
  return preset.id === 'custom' ? [...(service.can ?? [])] : [...preset.can];
}

/** "Groq at api.groq.com" for a log line: never the key. */
export function serviceNote(service: Pick<SavedService, 'preset' | 'baseUrl'>): string {
  const label = presetOf(service.preset)?.label ?? service.preset;
  try {
    return `${label} at ${new URL(service.baseUrl).host}`;
  } catch {
    return label;
  }
}
