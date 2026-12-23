// The microphone's audio as the host takes it on /voice: 16 kHz, mono, signed 16-bit little-endian PCM
// (STT_SAMPLE_RATE, which capture.ts passes in), in chunks of about 100 ms. The AudioWorklet (pcm-worklet.ts) runs this
// on the audio thread; it is plain code with no DOM and no imports (the worklet is built from it alone), so the tests
// run it as it is.

/** How much audio one chunk holds. */
export const CHUNK_MS = 100;

/** One sample from [-1, 1] floats to a signed 16-bit integer, clipped. */
export function toInt16(value: number): number {
  const clipped = Math.max(-1, Math.min(1, Number.isNaN(value) ? 0 : value));
  return Math.round(clipped < 0 ? clipped * 0x8000 : clipped * 0x7fff);
}

/**
 * Turns a stream of float samples at the AudioContext's rate into 16-bit samples at `outputRate`, across calls: what
 * one call leaves over (a fraction of an output sample) the next one finishes. Going down (48 kHz → 16 kHz), each
 * output sample is the mean of the input samples it covers, which also keeps the high frequencies from folding into
 * speech; going up (an 8 kHz microphone), it interpolates between the two nearest.
 */
export class PcmResampler {
  readonly #in: number;
  readonly #out: number;
  /** Input not yet used up, and where the next output sample starts in it, in input samples times the output rate:
   * whole numbers, so cutting the input differently never moves a window by a rounding error. */
  #rest: Float32Array = new Float32Array(0);
  #phase = 0;

  constructor(inputRate: number, outputRate: number) {
    if (!(inputRate >= 1 && outputRate >= 1)) throw new RangeError('Sample rates must be positive');
    this.#in = Math.round(inputRate);
    this.#out = Math.round(outputRate);
  }

  push(input: Float32Array): Int16Array {
    const buffer = this.#rest.length ? concat(this.#rest, input) : input;
    const step = this.#in;
    const unit = this.#out;
    const out = new Int16Array(Math.max(0, Math.ceil(((buffer.length + 1) * unit - this.#phase) / step) + 1));
    let count = 0;
    let phase = this.#phase;
    if (step >= unit) {
      while (phase + step <= buffer.length * unit) {
        const from = Math.floor(phase / unit);
        const to = Math.max(from + 1, Math.floor((phase + step) / unit));
        let sum = 0;
        for (let index = from; index < to; index++) sum += buffer[index]!;
        out[count++] = toInt16(sum / (to - from));
        phase += step;
      }
    } else {
      while (Math.floor(phase / unit) + 1 < buffer.length) {
        const index = Math.floor(phase / unit);
        const fraction = (phase - index * unit) / unit;
        out[count++] = toInt16(buffer[index]! * (1 - fraction) + buffer[index + 1]! * fraction);
        phase += step;
      }
    }
    const used = Math.min(Math.floor(phase / unit), buffer.length);
    this.#rest = buffer.slice(used);
    this.#phase = phase - used * unit;
    return out.slice(0, count);
  }
}

function concat(first: Float32Array, second: Float32Array): Float32Array {
  const joined = new Float32Array(first.length + second.length);
  joined.set(first);
  joined.set(second, first.length);
  return joined;
}

/** 16-bit samples as little-endian bytes, whatever the machine's own byte order. */
export function int16Bytes(samples: Int16Array): ArrayBuffer {
  const bytes = new ArrayBuffer(samples.length * 2);
  const view = new DataView(bytes);
  for (let index = 0; index < samples.length; index++) view.setInt16(index * 2, samples[index]!, true);
  return bytes;
}

/**
 * The microphone's float samples in, chunks of CHUNK_MS at `outputRate` (as bytes) out; flush() gives what is left once
 * the user stops.
 */
export class PcmChunker {
  readonly #resampler: PcmResampler;
  readonly #size: number;
  #pending = new Int16Array(0);

  constructor(inputRate: number, outputRate: number) {
    this.#resampler = new PcmResampler(inputRate, outputRate);
    this.#size = Math.round((outputRate * CHUNK_MS) / 1000);
  }

  push(input: Float32Array): ArrayBuffer[] {
    const samples = this.#resampler.push(input);
    const joined = new Int16Array(this.#pending.length + samples.length);
    joined.set(this.#pending);
    joined.set(samples, this.#pending.length);
    const chunks: ArrayBuffer[] = [];
    let offset = 0;
    for (; offset + this.#size <= joined.length; offset += this.#size)
      chunks.push(int16Bytes(joined.subarray(offset, offset + this.#size)));
    this.#pending = joined.slice(offset);
    return chunks;
  }

  flush(): ArrayBuffer | undefined {
    const rest = this.#pending;
    this.#pending = new Int16Array(0);
    return rest.length ? int16Bytes(rest) : undefined;
  }
}
