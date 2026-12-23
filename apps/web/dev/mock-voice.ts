// /voice on the mock host: answers one utterance with a scripted sentence after stt.end, as the batch services do,
// when Settings → AI services has a model for speech input (mock-services.ts). The audio is not listened to.
// Fictional data only. Dev only.
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { SttClientFrameSchema, type SttServerFrame } from '@mose/protocol';
import { sttReady } from './mock-services.ts';
import { acceptSocket } from './mock-socket.ts';

const SCRIPT = 'This is dictated text from the mock host.';

/** One utterance: stt.start → stt.ready, stt.end → stt.final a moment later. */
export function voiceUpgrade(request: IncomingMessage, socket: Duplex) {
  let started = 0;
  const write = acceptSocket(
    request,
    socket,
    text => {
      const parsed = SttClientFrameSchema.safeParse(JSON.parse(text));
      if (!parsed.success) return send({ t: 'stt.error', code: 'bad-request' });
      if (parsed.data.t === 'stt.start') {
        if (!sttReady()) return send({ t: 'stt.error', code: 'not-configured' });
        started = Date.now();
        return send({ t: 'stt.ready', partials: false });
      }
      const durationMs = Date.now() - started;
      setTimeout(
        () =>
          send(durationMs < 400 ? { t: 'stt.error', code: 'no-speech' } : { t: 'stt.final', text: SCRIPT, durationMs }),
        1200,
      );
    },
    () => {},
  );
  const send = (frame: SttServerFrame) => write(JSON.stringify(frame));
}
