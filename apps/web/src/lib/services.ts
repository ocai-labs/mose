// Settings → AI services, the parts that are not drawing: how a service and a use are
// named, which services and models a use's picker may offer, which uses a service carries, and the address and key
// rules of the Add service form.
import {
  CAPABILITY_OF_USE,
  type Capability,
  CHATGPT_DICTATION_MODEL,
  keyAddressOk,
  SERVICE_PRESETS,
  type ServiceModel,
  type ServicePreset,
  type ServicePresetId,
  type ServiceSummary,
  servicePresetOf,
  type Use,
  type UseChoice,
  type Uses,
} from '@mose/protocol';
import type { ServicesState } from '@/lib/connection/services.ts';
import { t } from '@/lib/i18n.ts';

/** A preset's name in the page's language. */
export function presetLabel(preset: ServicePreset): string {
  if (preset.id === 'custom') return t('Custom');
  if (preset.id === 'local-stt') return t('Local speech service');
  return preset.label;
}

/** A saved service's name: its preset's (one the page does not know goes by its id). */
export function serviceLabel(service: Pick<ServiceSummary, 'preset'>): string {
  const preset = servicePresetOf(service.preset);
  return preset ? presetLabel(preset) : service.preset;
}

/** An address on this computer: localhost, or the Docker host the box reaches it by. */
export function onThisComputer(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl.trim()).hostname;
    return /^(localhost|[\w-]+\.localhost|127(\.\d{1,3}){3}|\[::1\]|host\.docker\.internal)$/i.test(host);
  } catch {
    return false;
  }
}

/** How a saved service is reached: a sign-in, an API key, on this computer, or (a keyless custom one) elsewhere. */
export type ServiceKind = 'account' | 'key' | 'local' | 'other';

export function serviceKind(service: ServiceSummary): ServiceKind {
  const preset = servicePresetOf(service.preset);
  if (preset && 'account' in preset) return 'account';
  if (service.last4) return 'key';
  if ((preset && 'keyless' in preset) || onThisComputer(service.baseUrl)) return 'local';
  return 'other';
}

/** "· sign-in", "· API key", "· this computer" after a service's name. */
export function kindLabel(kind: ServiceKind): string | undefined {
  switch (kind) {
    case 'account':
      return t('sign-in');
    case 'key':
      return t('API key');
    case 'local':
      return t('this computer');
    default:
      return undefined;
  }
}

/** "Key ••••3f9a" for a service with a key. */
export const keyNote = (last4: string) => t('Key ••••{last4}', { last4 });

export const CAPABILITY_LABELS: Record<Capability, string> = {
  chat: t('Chat'),
  stt: t('Speech'),
  tts: t('Read aloud'),
};

/** The uses in the order the Uses card lists them. */
export const USE_ORDER: readonly Use[] = ['chat', 'browser', 'background', 'stt'];

export const USE_LABELS: Record<Use, string> = {
  chat: t('Chat'),
  browser: t('Browser'),
  background: t('Background'),
  stt: t('Speech input'),
};

/** The services a use's picker offers: the ones that can do what it needs. */
export const servicesFor = (services: readonly ServiceSummary[], use: Use): ServiceSummary[] =>
  services.filter(service => service.can.includes(CAPABILITY_OF_USE[use]));

/** A service's models a use's picker offers: the ones that do what it needs. */
export const modelsFor = (models: readonly ServiceModel[], use: Use): ServiceModel[] =>
  models.filter(model => model.can === CAPABILITY_OF_USE[use]);

/** The uses a service carries, in the Uses card's order. */
export const usesOn = (uses: Uses, serviceId: string): Use[] =>
  USE_ORDER.filter(use => uses[use]?.service === serviceId);

/** The saved service made from a preset, if there is one: Add service opens it rather than adding a second. */
export const connectedPreset = (services: readonly ServiceSummary[], preset: string): ServiceSummary | undefined =>
  services.find(service => service.preset === preset);

/** The presets Add service lists for a capability (all of them without one); Custom always, as it can do anything. */
export const presetsFor = (capability?: Capability): ServicePreset[] =>
  SERVICE_PRESETS.filter(
    preset => !capability || preset.id === 'custom' || (preset.can as readonly Capability[]).includes(capability),
  );

/** A model as its picker shows it: the name the service gives it, else its id (ChatGPT's dictation has a name). */
export function modelLabel(model: string, models: readonly ServiceModel[] = []): string {
  const listed = models.find(item => item.model === model);
  if (listed) return listed.displayName;
  return model === CHATGPT_DICTATION_MODEL ? t('ChatGPT dictation') : model;
}

/** The composer's microphone can listen: speech input picks a service that is there and works. */
export function micReady(state: ServicesState | undefined): boolean {
  const choice = state?.uses.stt;
  if (!choice) return false;
  const service = state.services.find(item => item.id === choice.service);
  return Boolean(service && !service.problem);
}

/** A picker's value for a service's model: the two joined by a newline, which neither can hold. */
export const choiceValue = (choice: Pick<UseChoice, 'service' | 'model'>) => `${choice.service}\n${choice.model}`;

/** The service and model a picker's value names, if it names one. */
export function choiceOf(value: string): { service: string; model: string } | undefined {
  const at = value.indexOf('\n');
  if (at <= 0 || at === value.length - 1) return undefined;
  return { service: value.slice(0, at), model: value.slice(at + 1) };
}

/** An address as the host compares them: trimmed, trailing slashes dropped. */
export const normalAddress = (baseUrl: string) => baseUrl.trim().replace(/\/+$/, '');

/**
 * Whether the service address can be sent: a web address whose part to fill in is filled in. A key goes only to https,
 * or to http on this computer (keyAddressOk); a service without a key may be at plain http.
 */
export function serviceAddressOk(baseUrl: string, withKey: boolean): boolean {
  const text = baseUrl.trim();
  if (/\s/.test(text) || /YOUR-RESOURCE/i.test(text)) return false;
  if (withKey) return keyAddressOk(text);
  try {
    return ['http:', 'https:'].includes(new URL(text).protocol);
  } catch {
    return false;
  }
}

/** Add service's form. can: what a custom service does (the user ticks it); others' come from their preset. */
export interface ServiceFields {
  preset: ServicePresetId;
  baseUrl: string;
  apiKey: string;
  can: Capability[];
}

/** The form for a preset: its address, no key, and its own capabilities (none ticked for custom). */
export function serviceFields(id: ServicePresetId): ServiceFields {
  const preset = servicePresetOf(id) ?? SERVICE_PRESETS[0];
  return { preset: preset.id, baseUrl: preset.baseUrl, apiKey: '', can: [...preset.can] };
}

/** Whether the form asks for a key: not for a keyless preset; optional for custom. */
export function keyField(id: ServicePresetId): 'none' | 'required' | 'optional' {
  const preset = servicePresetOf(id);
  if (!preset || 'keyless' in preset || 'account' in preset) return 'none';
  return preset.id === 'custom' ? 'optional' : 'required';
}

/** What services.add sends: no key for a keyless preset (not even one typed before), none for an empty field, and
 * the ticked capabilities only for custom. */
export function serviceAddOf(fields: ServiceFields) {
  const apiKey = keyField(fields.preset) === 'none' ? undefined : fields.apiKey.trim() || undefined;
  return {
    preset: fields.preset,
    baseUrl: fields.baseUrl.trim(),
    ...(apiKey ? { apiKey } : {}),
    ...(fields.preset === 'custom' ? { can: fields.can } : {}),
  };
}

/** Why the form cannot be sent yet, if it cannot. A key goes only to https (http on this computer). */
export function serviceProblem(fields: ServiceFields): string | undefined {
  const add = serviceAddOf(fields);
  const needs = keyField(fields.preset);
  if (!serviceAddressOk(add.baseUrl, add.apiKey !== undefined))
    return add.apiKey === undefined && needs !== 'required'
      ? t('Enter the service address, starting with http:// or https://')
      : t('Enter the service address, starting with https://');
  if (needs === 'required' && !add.apiKey) return t('Enter the API key for this service');
  if (fields.preset === 'custom' && !fields.can.length) return t('Tick at least one thing it can do');
  return undefined;
}
