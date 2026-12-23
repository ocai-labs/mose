// <stateDir>/services.json: the services this host is connected to and each use's pick,
// { v: 1, services: [...], uses: { chat, browser, background, stt } } (an empty use is null). 0600, since it holds the
// keys; written whole to a temporary file that then replaces it. A service or a use read back that breaks a rule
// (service-rules.ts; a file edited by hand) is dropped alone, with a log line, and the rest still works.
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  CAPABILITIES,
  CAPABILITY_OF_USE,
  type Capability,
  keyAddressOk,
  USES,
  type Use,
  type UseChoice,
} from '@mose/protocol';
import {
  CHATGPT_BASE_URL,
  CHATGPT_SERVICE,
  capabilitiesOf,
  keylessPreset,
  onAccount,
  onThisComputer,
  presetOf,
  type SavedService,
  validBaseUrl,
  validEffort,
  validKey,
  validModel,
  validServiceId,
} from './service-rules.ts';

/** Each use's pick; absent: none. */
export type SavedUses = Partial<Record<Use, UseChoice>>;

export interface SavedServices {
  services: SavedService[];
  uses: SavedUses;
}

export const emptyServices = (): SavedServices => ({ services: [], uses: {} });

/** A new service's id ("s-7f3a"), one no saved service has. */
export function newServiceId(taken: readonly { id: string }[]): string {
  for (;;) {
    const id = `s-${randomBytes(2).toString('hex')}`;
    if (!taken.some(service => service.id === id)) return id;
  }
}

/** The capabilities a custom service was saved with: known ones, each once, in CAPABILITIES' order. */
export function capabilityList(value: unknown): Capability[] {
  if (!Array.isArray(value)) return [];
  return CAPABILITIES.filter(capability => value.includes(capability));
}

/** A saved service read back: undefined when a rule does not hold for it. */
export function savedService(value: unknown): SavedService | undefined {
  const raw = value as Partial<Record<keyof SavedService, unknown>> | null;
  const preset = presetOf(raw?.preset);
  const id = raw?.id;
  if (!preset || !validServiceId(id)) return undefined;
  // The ChatGPT sign-in: one, by its fixed id, at its fixed address.
  if (onAccount(preset))
    return id === CHATGPT_SERVICE ? { id, preset: preset.id, baseUrl: CHATGPT_BASE_URL } : undefined;
  if (id === CHATGPT_SERVICE) return undefined;
  const baseUrl = raw?.baseUrl;
  if (typeof baseUrl !== 'string' || !validBaseUrl(baseUrl)) return undefined;
  const can = preset.id === 'custom' ? { can: capabilityList(raw?.can) } : {};
  if (keylessPreset(preset)) return { id, preset: preset.id, baseUrl, ...can };
  const apiKey = raw?.apiKey;
  if (apiKey === undefined) return onThisComputer(baseUrl) ? { id, preset: preset.id, baseUrl, ...can } : undefined;
  if (typeof apiKey !== 'string' || !validKey(apiKey) || !keyAddressOk(baseUrl)) return undefined;
  return { id, preset: preset.id, baseUrl, apiKey, ...can };
}

/** A use's pick read back: undefined when its service is not there, cannot do the use, or the model is no name. */
export function savedUse(use: Use, value: unknown, services: SavedService[]): UseChoice | undefined {
  const raw = value as Partial<Record<keyof UseChoice, unknown>> | null;
  const service = services.find(saved => saved.id === raw?.service);
  const model = raw?.model;
  if (!service || typeof model !== 'string' || !validModel(model)) return undefined;
  if (!capabilitiesOf(service).includes(CAPABILITY_OF_USE[use])) return undefined;
  return { service: service.id, model, ...(validEffort(raw?.effort) ? { effort: raw.effort } : {}) };
}

/** services.json's contents read back; what breaks a rule is left out and logged. */
export function parseServices(value: unknown, log: (line: string) => void): SavedServices {
  const raw = value as { services?: unknown; uses?: unknown } | null;
  const services: SavedService[] = [];
  for (const entry of Array.isArray(raw?.services) ? raw.services : []) {
    const service = savedService(entry);
    if (!service || services.some(saved => saved.id === service.id)) {
      log('[services] A service in services.json is invalid; ignored');
      continue;
    }
    services.push(service);
  }
  const uses: SavedUses = {};
  const rawUses = (raw?.uses ?? {}) as Partial<Record<Use, unknown>>;
  for (const use of USES) {
    if (rawUses[use] === undefined || rawUses[use] === null) continue;
    const choice = savedUse(use, rawUses[use], services);
    if (choice) uses[use] = choice;
    else log(`[services] The ${use} use in services.json is invalid; ignored`);
  }
  return { services, uses };
}

/** As written: the ChatGPT service without its fixed address, an empty use as null. */
function serialize(saved: SavedServices) {
  return {
    v: 1,
    services: saved.services.map(service =>
      service.id === CHATGPT_SERVICE ? { id: service.id, preset: service.preset } : service,
    ),
    uses: Object.fromEntries(USES.map(use => [use, saved.uses[use] ?? null])),
  };
}

/** Writes services.json (0600) through a temporary file. */
export function writeServices(file: string, saved: SavedServices): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(serialize(saved), null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, file);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
  try {
    chmodSync(file, 0o600);
  } catch {
    /* NTFS uses the profile ACL */
  }
}
