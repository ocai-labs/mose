// The microphone as 16 kHz PCM chunks (pcm-worklet.ts): getUserMedia with the browser's echo cancellation, noise
// suppression and gain control, an AudioContext at its own rate, and the worklet resampling on the audio thread.
import { STT_SAMPLE_RATE } from '@mose/protocol';
import { t } from '@/lib/i18n.ts';
import workletUrl from './pcm-worklet.ts?worker&url';

export interface MicCapture {
  /** The live microphone, for the level meter. */
  readonly stream: MediaStream;
  /** Stops listening: the last, shorter chunk comes first, then it resolves (at most after a moment) and lets go. */
  stop(): Promise<void>;
  /** Lets go at once (cancel); later chunks are dropped. */
  close(): void;
}

/** Why this page cannot record, or undefined when it can. */
export function microphoneProblem(
  env: { secure: boolean; mediaDevices: boolean; worklet: boolean } = {
    secure: typeof window !== 'undefined' && window.isSecureContext,
    mediaDevices: typeof navigator !== 'undefined' && typeof navigator.mediaDevices?.getUserMedia === 'function',
    worklet: typeof AudioWorkletNode !== 'undefined',
  },
): string | undefined {
  if (!env.secure)
    return t(
      'The microphone needs a secure address. Open Mose at http://localhost on this computer, or over HTTPS on other devices.',
    );
  if (!env.mediaDevices || !env.worklet) return t('This browser cannot record audio.');
  return undefined;
}

/** getUserMedia's refusal in words. */
export function microphoneError(error: unknown): string {
  const name = (error as { name?: unknown })?.name;
  if (name === 'NotAllowedError' || name === 'SecurityError')
    return t('Microphone access was blocked. Allow it for this site in the browser settings, then try again.');
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return t('No microphone was found.');
  if (name === 'NotReadableError') return t('The microphone is in use by another app.');
  return t('Could not start the microphone.');
}

/** How long stop() waits for the worklet's last chunk. */
const FLUSH_MS = 500;

/** Opens the microphone and calls onChunk with each ~100 ms of PCM; rejects with getUserMedia's or the worklet's error. */
export async function startCapture(onChunk: (pcm: ArrayBuffer) => void): Promise<MicCapture> {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  });
  const context = new AudioContext();
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    for (const track of stream.getTracks()) track.stop();
    void context.close().catch(() => {});
  };
  try {
    await context.audioWorklet.addModule(workletUrl);
    const source = context.createMediaStreamSource(stream);
    const node = new AudioWorkletNode(context, 'pcm-capture', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      channelCount: 1,
      channelCountMode: 'explicit',
      channelInterpretation: 'speakers',
      processorOptions: { outputRate: STT_SAMPLE_RATE },
    });
    let flushed: (() => void) | undefined;
    node.port.onmessage = event => {
      if (event.data === 'flushed') flushed?.();
      else if (!closed && event.data instanceof ArrayBuffer) onChunk(event.data);
    };
    source.connect(node);
    // Connected to the speakers so the browser keeps running it; it writes nothing, so nothing is heard.
    node.connect(context.destination);
    if (context.state === 'suspended') await context.resume();
    return {
      stream,
      stop: () =>
        new Promise<void>(resolve => {
          if (closed) return resolve();
          const done = () => {
            clearTimeout(timer);
            source.disconnect();
            close();
            resolve();
          };
          const timer = setTimeout(done, FLUSH_MS);
          flushed = done;
          node.port.postMessage('flush');
        }),
      close,
    };
  } catch (error) {
    close();
    throw error;
  }
}
