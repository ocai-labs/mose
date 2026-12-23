// services.json at the host's start. When it is missing it is made once from
// what came before it:
// - provider.json (the one model provider): a service, and its model, browser model, background model and effort as
//   uses.chat / browser / background. {} there means the user removed it: no service, and no fallback to .env.
// - voice.json (the speech service): uses.stt. One that used the model provider's key (useModelKey), or sits at the
//   model provider's address, goes on that service (the key kept once); any other becomes a service of its own; the
//   old local Qwen is not carried over (it was already treated as no service).
// - With no provider.json, the AI Gateway from .env (AI_GATEWAY_API_KEY, MOSE_MODEL, and MOSE_BACKGROUND_MODEL as
//   uses.background), as the host ran before a provider was saved. Once written it is an ordinary service, and .env's
//   key is not read again.
// The old files are then renamed *.migrated, kept for a manual way back. With nothing at all to carry over nothing is
// written, so a key added to .env later still counts.
import { readFileSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { UseChoice } from '@mose/protocol';
import {
  CHATGPT_SERVICE,
  capabilitiesOf,
  GATEWAY_BASE_URL,
  normalBaseUrl,
  type SavedService,
  validEffort,
  validKey,
  validModel,
} from './service-rules.ts';
import {
  capabilityList,
  emptyServices,
  newServiceId,
  parseServices,
  type SavedServices,
  savedService,
  writeServices,
} from './services-file.ts';

export interface LoadOptions {
  /** <stateDir>/services.json; provider.json and voice.json are looked for beside it. */
  file: string;
  /** With no provider.json: the AI Gateway with this model and key (MOSE_MODEL, AI_GATEWAY_API_KEY), and background
   * work on backgroundModel (MOSE_BACKGROUND_MODEL). Also the background model of a migrated Gateway provider that
   * named none. */
  fallback?: { model: string; apiKey?: string | undefined; backgroundModel?: string | undefined } | undefined;
  log(line: string): void;
}

type Read = { state: 'absent' } | { state: 'bad' } | { state: 'ok'; value: unknown };

function readJson(file: string, log: (line: string) => void): Read {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'absent' };
    log(`[services] ${file.split(/[\\/]/).pop()} could not be read`);
    return { state: 'bad' };
  }
  try {
    return { state: 'ok', value: JSON.parse(text) };
  } catch {
    log(`[services] ${file.split(/[\\/]/).pop()} is invalid; ignored`);
    return { state: 'bad' };
  }
}

/** The services and uses this host starts with: services.json, else what it is made from (written, and the old files
 * renamed). */
export function loadServices(options: LoadOptions): SavedServices {
  const { file, log } = options;
  const read = readJson(file, log);
  if (read.state === 'ok') return parseServices(read.value, log);
  // A services.json that cannot be read is left for the user to look at; nothing is made over it.
  if (read.state === 'bad') return emptyServices();
  const made = migrate(options);
  if (!made) return emptyServices();
  writeServices(file, made.saved);
  for (const old of made.from) {
    try {
      renameSync(old, `${old}.migrated`);
    } catch {
      log(`[services] ${old.split(/[\\/]/).pop()} could not be renamed after it was carried over`);
    }
  }
  const { services, uses } = made.saved;
  log(
    `[services] services.json made from ${made.from.length ? made.from.map(old => old.split(/[\\/]/).pop()).join(' and ') : '.env'}: ${services.length} service(s), uses ${Object.keys(uses).join(', ') || 'none'}`,
  );
  return made.saved;
}

/** What services.json is made from, and the old files it came from; undefined when there is nothing. */
function migrate({ file, fallback, log }: LoadOptions): { saved: SavedServices; from: string[] } | undefined {
  const providerFile = join(dirname(file), 'provider.json');
  const voiceFile = join(dirname(file), 'voice.json');
  const provider = readJson(providerFile, log);
  const voice = readJson(voiceFile, log);
  const saved = emptyServices();
  const chat =
    provider.state === 'absent'
      ? fromEnv(saved, fallback)
      : provider.state === 'ok'
        ? fromProvider(saved, provider.value, fallback?.backgroundModel, log)
        : undefined;
  if (voice.state === 'ok') fromVoice(saved, (voice.value as { stt?: unknown } | null)?.stt, chat, log);
  const from = [
    ...(provider.state === 'absent' ? [] : [providerFile]),
    ...(voice.state === 'absent' ? [] : [voiceFile]),
  ];
  if (!from.length && !saved.services.length) return undefined;
  return { saved, from };
}

const modelName = (value: unknown): string | undefined =>
  typeof value === 'string' && validModel(value.trim()) ? value.trim() : undefined;

/** The AI Gateway from .env as the chat service; undefined without a key. */
function fromEnv(saved: SavedServices, fallback: LoadOptions['fallback']): SavedService | undefined {
  const model = modelName(fallback?.model);
  const apiKey = fallback?.apiKey;
  if (!model || !apiKey || !validKey(apiKey)) return undefined;
  const service: SavedService = {
    id: newServiceId(saved.services),
    preset: 'gateway',
    baseUrl: GATEWAY_BASE_URL,
    apiKey,
  };
  saved.services.push(service);
  saved.uses.chat = { service: service.id, model };
  const background = modelName(fallback?.backgroundModel);
  if (background) saved.uses.background = { service: service.id, model: background };
  return service;
}

/** provider.json as a service and the chat, browser and background uses; undefined for {} or one that is invalid. */
function fromProvider(
  saved: SavedServices,
  value: unknown,
  envBackground: string | undefined,
  log: (line: string) => void,
): SavedService | undefined {
  const raw = value as Record<string, unknown> | null;
  // {}: removed by the user.
  if (!raw || typeof raw !== 'object' || Object.keys(raw).length === 0) return undefined;
  const id = raw.preset === 'chatgpt' ? CHATGPT_SERVICE : newServiceId(saved.services);
  const service = savedService({
    id,
    preset: raw.preset,
    baseUrl: typeof raw.baseUrl === 'string' ? raw.baseUrl : '',
    apiKey: raw.apiKey,
    ...(raw.preset === 'custom' ? { can: ['chat'] } : {}),
  });
  const model = modelName(raw.model);
  if (!service || !model) {
    log('[services] provider.json is invalid; not carried over');
    return undefined;
  }
  saved.services.push(service);
  const pick = (name: string | undefined): UseChoice | undefined => (name ? { service: id, model: name } : undefined);
  saved.uses.chat = { service: id, model, ...(validEffort(raw.effort) ? { effort: raw.effort } : {}) };
  const browser = pick(modelName(raw.browserModel));
  // MOSE_BACKGROUND_MODEL counted only while the provider was the Gateway (its ids are Gateway ids).
  const background = pick(
    modelName(raw.backgroundModel) ?? (service.preset === 'gateway' ? modelName(envBackground) : undefined),
  );
  if (browser) saved.uses.browser = browser;
  if (background) saved.uses.background = background;
  return service;
}

/** The old speech presets, as services. */
const STT_PRESETS: Record<string, 'openai' | 'groq' | 'custom'> = { openai: 'openai', groq: 'groq', custom: 'custom' };

/** voice.json's speech service as uses.stt: on the chat service when it shares its address, else on its own. */
function fromVoice(saved: SavedServices, value: unknown, chat: SavedService | undefined, log: (line: string) => void) {
  const raw = value as Record<string, unknown> | null | undefined;
  if (!raw) return;
  const preset = typeof raw.preset === 'string' ? STT_PRESETS[raw.preset] : undefined;
  const model = modelName(raw.model);
  if (!preset || !model || typeof raw.baseUrl !== 'string') {
    log('[services] The speech service in voice.json is not carried over');
    return;
  }
  const baseUrl = normalBaseUrl(raw.baseUrl);
  const shared = chat && normalBaseUrl(chat.baseUrl) === baseUrl ? chat : undefined;
  if (raw.useModelKey === true && !shared) {
    log('[services] The speech service in voice.json used a key that is gone; not carried over');
    return;
  }
  if (shared && canListen(shared)) {
    saved.uses.stt = { service: shared.id, model };
    return;
  }
  // A service of its own; with the model provider's key when it used that one.
  const apiKey = raw.useModelKey === true ? shared?.apiKey : raw.apiKey;
  const service = savedService({
    id: newServiceId(saved.services),
    preset,
    baseUrl,
    apiKey,
    ...(preset === 'custom' ? { can: ['stt'] } : {}),
  });
  if (!service) {
    log('[services] The speech service in voice.json is invalid; not carried over');
    return;
  }
  saved.services.push(service);
  saved.uses.stt = { service: service.id, model };
}

/** Whether speech input can go on this service: it can, or it is custom and now also does it. */
function canListen(service: SavedService): boolean {
  if (capabilitiesOf(service).includes('stt')) return true;
  if (service.preset !== 'custom') return false;
  service.can = capabilityList([...(service.can ?? []), 'stt']);
  return true;
}
