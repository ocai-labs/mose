// Speech input's service: the saved service uses.stt points at (model/providers.ts), as
// the adapter that reaches it needs it (voice/stt.ts SttService). The ChatGPT sign-in transcribes with its own
// dictation (kind chatgpt: the session brings the tokens, so no key here); the AI Gateway with its own speech API
// (kind gateway); any other service through OpenAI's /audio/transcriptions (batch). A key goes only where it may
// travel (keyAddressOk); a keyless preset, or a service on this computer, may have none.
import { keyAddressOk } from '@mose/protocol';
import { keylessPreset, onThisComputer, presetOf, type SavedService } from '../model/service-rules.ts';
import { SttError, type SttService } from './stt.ts';

/**
 * The service an utterance is transcribed on; undefined without one. Throws SttError no-key when it cannot be used
 * now (a ChatGPT sign-in that ended, a service that needs a key it does not have).
 */
export function speechInput(
  service: SavedService | undefined,
  model: string | undefined,
  chatgptSignedIn: boolean,
): SttService | undefined {
  if (!service || !model) return undefined;
  const { id, baseUrl, apiKey } = service;
  if (service.preset === 'chatgpt') {
    if (!chatgptSignedIn) throw new SttError('no-key');
    return { kind: 'chatgpt', id, baseUrl, model };
  }
  const key = apiKey && keyAddressOk(baseUrl) ? apiKey : undefined;
  if (service.preset === 'gateway') {
    if (!key) throw new SttError('no-key');
    return { kind: 'gateway', id, baseUrl, model, apiKey: key };
  }
  if (!key && !keylessPreset(presetOf(service.preset)) && !onThisComputer(baseUrl)) throw new SttError('no-key');
  return { kind: 'batch', id, baseUrl, model, ...(key ? { apiKey: key } : {}) };
}
