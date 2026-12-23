// The speech-to-text adapter for the service speech input uses (stt.ts), by how the service is reached:
// batch (OpenAI's /audio/transcriptions, the default), chatgpt (the ChatGPT sign-in's
// dictation), gateway (the Vercel AI Gateway's transcription).
import type { ChatGptSession } from '@mose/chatgpt';
import { BatchAdapter } from './batch.ts';
import { ChatGptSttAdapter } from './chatgpt.ts';
import { GatewaySttAdapter } from './gateway.ts';
import type { SttAdapter, SttService } from './stt.ts';

export interface SttDeps {
  log(line: string): void;
  /** Tests replace the uploads. */
  fetch?: typeof fetch;
  /** The ChatGPT sign-in, for the chatgpt kind. */
  chatgpt?: ChatGptSession | undefined;
}

export function sttAdapter(service: SttService, deps: SttDeps): SttAdapter {
  switch (service.kind ?? 'batch') {
    case 'chatgpt':
      return new ChatGptSttAdapter(deps);
    case 'gateway':
      return new GatewaySttAdapter(service, deps);
    default:
      return new BatchAdapter(service, deps);
  }
}
