import type { RandomSource } from '../../src/random/random-source.js';

/**
 * Returns scripted byte arrays in order, then a counting pattern (1, 2, 3, ...) once the
 * script runs out. Every request is recorded as its length.
 */
export class FakeRandomSource implements RandomSource {
  readonly requestedLengths: number[] = [];
  private readonly script: Uint8Array[] = [];
  private counter = 0;

  /** Queues bytes for the next call. The call asks for the length of what is queued or less. */
  enqueue(...chunks: (Uint8Array | readonly number[])[]): this {
    for (const chunk of chunks) {
      this.script.push(Uint8Array.from(chunk));
    }
    return this;
  }

  /** Queues the four bytes that `randomFraction` turns into this fraction (a multiple of 1/256). */
  enqueueFraction(fraction: number): this {
    return this.enqueue([Math.floor(fraction * 256), 0, 0, 0]);
  }

  bytes(length: number): Uint8Array {
    this.requestedLengths.push(length);
    const next = this.script.shift();
    if (next !== undefined) {
      if (next.length !== length) {
        throw new Error(`scripted ${String(next.length)} bytes but ${String(length)} were asked`);
      }
      return next;
    }
    const bytes = new Uint8Array(length);
    for (let index = 0; index < length; index += 1) {
      this.counter += 1;
      bytes[index] = this.counter & 0xff;
    }
    return bytes;
  }
}
