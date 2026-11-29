/** A source of random bytes, injected so tests can pin nonces and jitter. */
export interface RandomSource {
  /** Returns `length` random bytes. */
  bytes(length: number): Uint8Array;
}

/** Cryptographically strong randomness from the platform. */
export const systemRandomSource: RandomSource = {
  bytes(length: number): Uint8Array {
    const bytes = new Uint8Array(length);
    globalThis.crypto.getRandomValues(bytes);
    return bytes;
  },
};

/** A number in `[0, 1)` built from four random bytes. */
export function randomFraction(source: RandomSource): number {
  const bytes = source.bytes(4);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return view.getUint32(0) / 2 ** 32;
}

/** Lowercase hexadecimal text for the bytes, two characters per byte. */
export function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}
