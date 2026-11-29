import { describe, expect, it } from 'vitest';
import { nextRenewalAtMs } from '../src/manager/renewal.js';
import type { PortMapping } from '../src/types/mapping.js';
import { FakeRandomSource } from './doubles/fake-random-source.js';

const mapping: PortMapping = {
  id: 'pcp/192.168.1.1/TCP/8080',
  natProtocol: 'pcp',
  target: { interfaceAddress: '192.168.1.20', gatewayAddress: '192.168.1.1' },
  protocol: 'TCP',
  internalPort: 8080,
  externalPort: 8080,
  lifetimeSeconds: 1000,
  createdAtMs: 10_000,
  expiresAtMs: 10_000 + 1_000_000,
};

function next(
  overrides: Partial<{
    attempt: number;
    nowMs: number;
    lastAttemptMs: number | undefined;
    notBeforeMs: number | undefined;
    minGapMs: number;
    fraction: number;
    mapping: PortMapping;
  }> = {},
): number | undefined {
  const random = new FakeRandomSource().enqueueFraction(overrides.fraction ?? 0);
  return nextRenewalAtMs({
    mapping: overrides.mapping ?? mapping,
    attempt: overrides.attempt ?? 0,
    nowMs: overrides.nowMs ?? 10_000,
    lastAttemptMs: overrides.lastAttemptMs,
    notBeforeMs: overrides.notBeforeMs,
    minGapMs: overrides.minGapMs ?? 4000,
    random,
  });
}

describe('nextRenewalAtMs', () => {
  it.each([
    // attempt, fraction, expected share of the lifetime
    [0, 0, 1 / 2],
    [0, 0.5, 1 / 2 + 1 / 16],
    [1, 0, 3 / 4],
    [1, 0.5, 3 / 4 + 1 / 32],
    [2, 0, 7 / 8],
    [3, 0, 15 / 16],
  ])('puts attempt %i with fraction %f at %f of the lifetime', (attempt, fraction, share) => {
    expect(next({ attempt, fraction })).toBeCloseTo(10_000 + share * 1_000_000, 3);
  });

  it('keeps every attempt inside its window for any random value', () => {
    for (let attempt = 0; attempt < 6; attempt += 1) {
      for (const fraction of [0, 0.25, 0.5, 0.75, 0.99]) {
        const at = next({ attempt, fraction }) ?? Number.NaN;
        const low = 1 - 2 ** -(attempt + 1);
        expect(at).toBeGreaterThanOrEqual(10_000 + low * 1_000_000 - 1e-6);
        expect(at).toBeLessThanOrEqual(10_000 + (low + 2 ** -(attempt + 3)) * 1_000_000 + 1e-6);
      }
    }
  });

  it('returns whole milliseconds, rounding up', () => {
    expect(Number.isInteger(next({ attempt: 1, fraction: 0.3 }))).toBe(true);
    expect(
      next({
        mapping: { ...mapping, createdAtMs: 0, expiresAtMs: 3, lifetimeSeconds: 0 },
        nowMs: 0,
      }),
    ).toBe(2);
  });

  it('never returns a time in the past', () => {
    expect(next({ attempt: 0, nowMs: 900_000 })).toBe(900_000);
  });

  it('waits the minimum gap after the previous attempt', () => {
    expect(next({ attempt: 0, nowMs: 600_000, lastAttemptMs: 599_000 })).toBe(603_000);
  });

  it('waits for the hold-down', () => {
    expect(next({ attempt: 0, notBeforeMs: 800_000 })).toBe(800_000);
  });

  it('gives up when the next attempt would be at or after expiry', () => {
    expect(next({ attempt: 0, nowMs: 1_010_000 })).toBeUndefined();
    expect(next({ attempt: 0, notBeforeMs: 5_000_000 })).toBeUndefined();
    expect(next({ attempt: 0, nowMs: 1_009_999 })).toBe(1_009_999);
  });

  it('pushes a late attempt past expiry when the gap does not fit', () => {
    const short: PortMapping = { ...mapping, lifetimeSeconds: 20, expiresAtMs: 10_000 + 20_000 };

    expect(next({ mapping: short, attempt: 2, lastAttemptMs: 25_000 })).toBe(29_000);
    expect(next({ mapping: short, attempt: 3, lastAttemptMs: 29_000 })).toBeUndefined();
  });

  it('reads four random bytes per decision', () => {
    const random = new FakeRandomSource();
    nextRenewalAtMs({
      mapping,
      attempt: 0,
      nowMs: 0,
      lastAttemptMs: undefined,
      notBeforeMs: undefined,
      minGapMs: 1,
      random,
    });
    expect(random.requestedLengths).toEqual([4]);
  });
});
