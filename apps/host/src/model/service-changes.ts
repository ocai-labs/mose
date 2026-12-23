// What services.add, services.update and uses.set would save (providers.ts applies it), checked against the rules in
// service-rules.ts whatever the page did. Each throws a ServiceRefusal, in words for the user, and then nothing is
// saved.
import { CAPABILITY_OF_USE, type Capability, type Use, type UseChoice } from '@mose/protocol';
import {
  capabilitiesOf,
  keylessPreset,
  keyToSave,
  normalBaseUrl,
  onAccount,
  presetOf,
  type SavedService,
  ServiceRefusal,
  validBaseUrl,
  validModel,
} from './service-rules.ts';
import { capabilityList, newServiceId } from './services-file.ts';

/** services.add as the page sends it. */
export interface ServiceAdd {
  preset: string;
  baseUrl: string;
  apiKey?: string | undefined;
  can?: Capability[] | undefined;
}

/** services.update as the page sends it: what is absent stays (a new address without a key drops the saved key). */
export interface ServiceUpdate {
  id: string;
  baseUrl?: string | undefined;
  apiKey?: string | undefined;
  can?: Capability[] | undefined;
}

const NO_ADDRESS = 'Enter the service address, starting with https://';

/** A custom service's capabilities: at least one. */
function ticked(can: Capability[] | undefined): Capability[] {
  const list = capabilityList(can);
  if (!list.length) throw new ServiceRefusal('Tick at least one thing the service can do.');
  return list;
}

/** The service services.add saves, with a new id (none of `services`). */
export function addedService(services: readonly SavedService[], add: ServiceAdd): SavedService {
  const preset = presetOf(add.preset);
  if (!preset) throw new ServiceRefusal('Unknown service.');
  if (onAccount(preset)) throw new ServiceRefusal('ChatGPT is added by signing in to it.');
  const baseUrl = normalBaseUrl(add.baseUrl);
  if (!validBaseUrl(baseUrl)) throw new ServiceRefusal(NO_ADDRESS);
  const can = preset.id === 'custom' ? { can: ticked(add.can) } : {};
  const apiKey = keyToSave(keylessPreset(preset), undefined, baseUrl, add.apiKey);
  return { id: newServiceId(services), preset: preset.id, baseUrl, ...(apiKey ? { apiKey } : {}), ...can };
}

/** `current` as services.update changes it. */
export function updatedService(current: SavedService, change: ServiceUpdate): SavedService {
  const preset = presetOf(current.preset);
  if (onAccount(preset)) throw new ServiceRefusal('The ChatGPT sign-in has nothing to change. Sign in again instead.');
  const baseUrl = change.baseUrl === undefined ? current.baseUrl : normalBaseUrl(change.baseUrl);
  if (!validBaseUrl(baseUrl)) throw new ServiceRefusal(NO_ADDRESS);
  const can =
    current.preset === 'custom' ? { can: change.can === undefined ? (current.can ?? []) : ticked(change.can) } : {};
  const apiKey = keyToSave(keylessPreset(preset), current, baseUrl, change.apiKey);
  return { id: current.id, preset: current.preset, baseUrl, ...(apiKey ? { apiKey } : {}), ...can };
}

const USE_WORDS: Record<Use, string> = {
  chat: 'chat',
  browser: 'the browser',
  background: 'background work',
  stt: 'speech input',
};

/** The pick uses.set saves for `use`: a saved service that can do it, and a model name. */
export function checkedUse(services: readonly SavedService[], use: Use, choice: UseChoice): UseChoice {
  const service = services.find(saved => saved.id === choice.service);
  if (!service) throw new ServiceRefusal('That service is no longer connected.');
  if (!capabilitiesOf(service).includes(CAPABILITY_OF_USE[use]))
    throw new ServiceRefusal(`That service cannot do ${USE_WORDS[use]}.`);
  const model = choice.model.trim();
  if (!validModel(model)) throw new ServiceRefusal('Pick a model the service has.');
  return { service: service.id, model, ...(choice.effort ? { effort: choice.effort } : {}) };
}

/** The uses still possible once `services` are the saved ones: a use on a service gone, or one that no longer does
 * what the use needs, becomes empty. */
export function usesStill(
  services: readonly SavedService[],
  uses: Partial<Record<Use, UseChoice>>,
): Partial<Record<Use, UseChoice>> {
  return Object.fromEntries(
    Object.entries(uses).filter(([use, choice]) => {
      const service = services.find(saved => saved.id === choice?.service);
      return service !== undefined && capabilitiesOf(service).includes(CAPABILITY_OF_USE[use as Use]);
    }),
  );
}
