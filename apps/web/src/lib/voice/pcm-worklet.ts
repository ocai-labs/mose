// The AudioWorklet that turns the microphone into the PCM /voice takes (pcm.ts): it runs on the audio thread, posts a
// chunk of about 100 ms (an ArrayBuffer, transferred) as each fills, and on 'flush' posts what is left and then
// 'flushed'. Vite builds it as a file of its own (capture.ts imports it with ?worker&url), so it loads from this origin
// under the page's CSP (script-src 'self'), not from a blob: URL.
import { PcmChunker } from './pcm.ts';

// The AudioWorkletGlobalScope's names, which TypeScript's DOM library does not have.
declare const sampleRate: number;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}
declare function registerProcessor(
  name: string,
  processor: new (options: { processorOptions: { outputRate: number } }) => AudioWorkletProcessor,
): void;

/** processorOptions.outputRate: the rate the host takes (STT_SAMPLE_RATE); the input is the AudioContext's own. */
class PcmCapture extends AudioWorkletProcessor {
  readonly #chunker: PcmChunker;

  constructor(options: { processorOptions: { outputRate: number } }) {
    super();
    this.#chunker = new PcmChunker(sampleRate, options.processorOptions.outputRate);
    this.port.onmessage = event => {
      if (event.data !== 'flush') return;
      const rest = this.#chunker.flush();
      if (rest) this.port.postMessage(rest, [rest]);
      this.port.postMessage('flushed');
    };
  }

  /** The first input's first channel (the source is mono, or the browser mixed it down to one); outputs stay silent. */
  process(inputs: Float32Array[][]): boolean {
    const channel = inputs[0]?.[0];
    if (channel?.length) for (const chunk of this.#chunker.push(channel)) this.port.postMessage(chunk, [chunk]);
    return true;
  }
}

registerProcessor('pcm-capture', PcmCapture);
