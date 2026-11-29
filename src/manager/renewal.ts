import { randomFraction, type RandomSource } from '../random/random-source.js';
import type { PortMapping } from '../types/mapping.js';

export interface RenewalInput {
  readonly mapping: PortMapping;
  /** Attempts already made since the last grant, so the next one is attempt `attempt`. */
  readonly attempt: number;
  readonly nowMs: number;
  /** When the previous attempt began, if there was one since the last grant. */
  readonly lastAttemptMs: number | undefined;
  /** No attempt before this time, from a `retryAfterSeconds` hold-down. */
  readonly notBeforeMs: number | undefined;
  readonly minGapMs: number;
  readonly random: RandomSource;
}

/**
 * When to make the next renewal attempt, following RFC 6887 section 11.2.1.
 *
 * Attempt `k` falls at a random point from `1 - 2^-(k+1)` to `1 - 2^-(k+1) + 2^-(k+3)` of the
 * granted lifetime, measured from the grant. It is also never earlier than `minGapMs` after
 * the previous attempt, never earlier than the hold-down, and never earlier than now.
 *
 * Returns the time of the attempt in whole epoch milliseconds, or `undefined` when that time is at
 * or after expiry, which means the mapping can no longer be saved.
 */
export function nextRenewalAtMs(input: RenewalInput): number | undefined {
  const { mapping, attempt } = input;
  const lifetimeMs = mapping.expiresAtMs - mapping.createdAtMs;
  const low = 1 - 2 ** -(attempt + 1);
  const width = 2 ** -(attempt + 3);
  const point = mapping.createdAtMs + lifetimeMs * (low + width * randomFraction(input.random));

  let at = Math.max(point, input.nowMs);
  if (input.lastAttemptMs !== undefined) {
    at = Math.max(at, input.lastAttemptMs + input.minGapMs);
  }
  if (input.notBeforeMs !== undefined) {
    at = Math.max(at, input.notBeforeMs);
  }
  // Whole milliseconds, like every other time in the library.
  at = Math.ceil(at);
  return at < mapping.expiresAtMs ? at : undefined;
}
