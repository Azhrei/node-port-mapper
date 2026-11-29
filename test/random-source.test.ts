import { describe, expect, it } from 'vitest';
import { randomFraction, systemRandomSource, toHex } from '../src/random/random-source.js';
import { FakeRandomSource } from './doubles/fake-random-source.js';

describe('systemRandomSource', () => {
  it('returns the requested number of bytes, different each time', () => {
    const first = systemRandomSource.bytes(12);
    const second = systemRandomSource.bytes(12);

    expect(first).toHaveLength(12);
    expect(second).toHaveLength(12);
    expect(toHex(first)).not.toBe(toHex(second));
  });
});

describe('randomFraction', () => {
  it('maps four bytes onto [0, 1)', () => {
    expect(randomFraction(new FakeRandomSource().enqueue([0, 0, 0, 0]))).toBe(0);
    expect(randomFraction(new FakeRandomSource().enqueue([0x80, 0, 0, 0]))).toBe(0.5);
    expect(randomFraction(new FakeRandomSource().enqueue([0xff, 0xff, 0xff, 0xff]))).toBeLessThan(
      1,
    );
  });
});

describe('toHex', () => {
  it('writes two lowercase characters per byte', () => {
    expect(toHex(Uint8Array.of(0, 1, 0xab, 0xff))).toBe('0001abff');
    expect(toHex(new Uint8Array(0))).toBe('');
  });
});

describe('FakeRandomSource', () => {
  it('plays the script, then counts, and records lengths', () => {
    const random = new FakeRandomSource().enqueue([9, 9]);

    expect(random.bytes(2)).toEqual(Uint8Array.of(9, 9));
    expect(random.bytes(3)).toEqual(Uint8Array.of(1, 2, 3));
    expect(random.requestedLengths).toEqual([2, 3]);
  });

  it('refuses a scripted chunk of the wrong length', () => {
    expect(() => new FakeRandomSource().enqueue([1, 2]).bytes(3)).toThrow(/scripted 2 bytes/);
  });
});
