import { describe, expect, it } from 'vitest';
import {
  fromPcpBytes,
  isGlobalIPv6,
  isUnspecified,
  toPcpBytes,
  unspecifiedAddress,
} from '../src/protocols/pcp/ip-address.js';
import { ipv6, mapped, ZERO_IPV6 } from './doubles/pcp-packets.js';

describe('toPcpBytes', () => {
  it('writes IPv4 as an IPv4-mapped address', () => {
    expect(toPcpBytes('192.168.1.20')).toEqual(Uint8Array.from(mapped(192, 168, 1, 20)));
    expect(toPcpBytes('0.0.0.0')).toEqual(Uint8Array.from(mapped(0, 0, 0, 0)));
  });

  it.each([
    ['::', ZERO_IPV6],
    ['::1', ipv6(0, 0, 0, 0, 0, 0, 0, 1)],
    ['1::', ipv6(1, 0, 0, 0, 0, 0, 0, 0)],
    ['2001:db8::1', ipv6(0x2001, 0xdb8, 0, 0, 0, 0, 0, 1)],
    ['2001:DB8::A', ipv6(0x2001, 0xdb8, 0, 0, 0, 0, 0, 0xa)],
    ['1:2:3:4:5:6:7:8', ipv6(1, 2, 3, 4, 5, 6, 7, 8)],
    ['1:2::7:8', ipv6(1, 2, 0, 0, 0, 0, 7, 8)],
    ['fe80::1', ipv6(0xfe80, 0, 0, 0, 0, 0, 0, 1)],
    ['64:ff9b::192.0.2.1', ipv6(0x64, 0xff9b, 0, 0, 0, 0, 0xc000, 0x201)],
    ['::ffff:1.2.3.4', mapped(1, 2, 3, 4)],
    ['1:2:3:4:5:6:1.2.3.4', ipv6(1, 2, 3, 4, 5, 6, 0x102, 0x304)],
  ])('writes the IPv6 address %s', (text, expected) => {
    expect(toPcpBytes(text)).toEqual(Uint8Array.from(expected));
  });

  it.each(['', 'abc', '1.2.3', '1.2.3.4.5', '300.1.1.1', '1::2::3', 'fe80::1%eth0', '[::1]'])(
    'rejects %j',
    (text) => {
      expect(() => toPcpBytes(text)).toThrow(/not an IP address/);
    },
  );
});

describe('fromPcpBytes', () => {
  it('reads IPv4-mapped addresses as dotted text', () => {
    expect(fromPcpBytes(Uint8Array.from(mapped(203, 0, 113, 7)))).toBe('203.0.113.7');
  });

  it.each([
    [ZERO_IPV6, '::'],
    [ipv6(0, 0, 0, 0, 0, 0, 0, 1), '::1'],
    [ipv6(1, 0, 0, 0, 0, 0, 0, 0), '1::'],
    [ipv6(0x2001, 0xdb8, 0, 0, 0, 0, 0, 1), '2001:db8::1'],
    [ipv6(0x2001, 0xdb8, 0, 0, 1, 0, 0, 1), '2001:db8::1:0:0:1'],
    [ipv6(0x2001, 0xdb8, 0, 1, 1, 1, 1, 1), '2001:db8:0:1:1:1:1:1'],
    [ipv6(0x2001, 0xdb8, 0, 0, 0, 1, 0, 0), '2001:db8::1:0:0'],
    [ipv6(0xabcd, 0xef01, 0, 0, 0, 0, 0, 0xffff), 'abcd:ef01::ffff'],
    [ipv6(1, 2, 3, 4, 5, 6, 7, 8), '1:2:3:4:5:6:7:8'],
  ])('reads %j as %s', (bytes, expected) => {
    expect(fromPcpBytes(Uint8Array.from(bytes))).toBe(expected);
  });

  it('round trips what it writes', () => {
    for (const text of [
      '10.0.0.1',
      '2001:db8::1',
      '::',
      '1::',
      'fd00::1:0:0:1',
      '8:7:6:5:4:3:2:1',
    ]) {
      expect(fromPcpBytes(toPcpBytes(text))).toBe(text);
    }
  });

  it('rejects the wrong length', () => {
    expect(() => fromPcpBytes(new Uint8Array(4))).toThrow(/not an IP address/);
  });
});

describe('unspecifiedAddress and isUnspecified', () => {
  it('gives the all-zeros address of each family in its RFC form', () => {
    expect(toPcpBytes(unspecifiedAddress(4))).toEqual(Uint8Array.from(mapped(0, 0, 0, 0)));
    expect(toPcpBytes(unspecifiedAddress(6))).toEqual(Uint8Array.from(ZERO_IPV6));
  });

  it('recognizes both all-zeros forms and nothing else', () => {
    expect(isUnspecified(Uint8Array.from(ZERO_IPV6))).toBe(true);
    expect(isUnspecified(Uint8Array.from(mapped(0, 0, 0, 0)))).toBe(true);
    expect(isUnspecified(Uint8Array.from(mapped(0, 0, 0, 1)))).toBe(false);
    expect(isUnspecified(Uint8Array.from(ipv6(0, 0, 0, 0, 0, 0, 0, 1)))).toBe(false);
    expect(isUnspecified(new Uint8Array(4))).toBe(false);
  });
});

describe('isGlobalIPv6', () => {
  it.each(['2001:db8::1', '2a00:1450::1', '3fff::1'])('accepts %s', (text) => {
    expect(isGlobalIPv6(toPcpBytes(text))).toBe(true);
  });

  it.each(['::', '::1', 'fe80::1', 'febf::1', 'fc00::1', 'fd12:3456::1', 'ff02::1'])(
    'rejects %s',
    (text) => {
      expect(isGlobalIPv6(toPcpBytes(text))).toBe(false);
    },
  );
});
