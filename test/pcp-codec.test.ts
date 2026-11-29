import { describe, expect, it } from 'vitest';
import {
  decodeMapData,
  decodeResponse,
  encodeAnnounce,
  encodeMapRequest,
  nonceFromHex,
} from '../src/protocols/pcp/codec.js';
import {
  announceReply,
  ipv6,
  mapReply,
  mapped,
  natPmpUnsupportedVersionReply,
  u32,
  ZERO_IPV6,
} from './doubles/pcp-packets.js';

const NONCE = Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12);

describe('encodeAnnounce', () => {
  it('is a 24 byte header with opcode 0, lifetime 0, and the client address', () => {
    expect(encodeAnnounce('192.168.1.20')).toEqual(
      Uint8Array.from([2, 0, 0, 0, 0, 0, 0, 0, ...mapped(192, 168, 1, 20)]),
    );
  });

  it('rejects an address that is not an IP address', () => {
    expect(() => encodeAnnounce('router')).toThrow(/not an IP address/);
  });
});

describe('encodeMapRequest', () => {
  const base = {
    clientAddress: '192.168.1.20',
    nonce: NONCE,
    protocol: 'TCP',
    internalPort: 8080,
    suggestedExternalPort: 8081,
    suggestedExternalAddress: '0.0.0.0',
    lifetimeSeconds: 3600,
  } as const;

  it('writes the header, nonce, protocol number, ports, and suggested address', () => {
    expect(encodeMapRequest(base)).toEqual(
      Uint8Array.from([
        ...[2, 1, 0, 0, ...u32(3600), ...mapped(192, 168, 1, 20)],
        ...NONCE,
        ...[6, 0, 0, 0, 0x1f, 0x90, 0x1f, 0x91],
        ...mapped(0, 0, 0, 0),
      ]),
    );
  });

  it('uses protocol number 17 for UDP and writes the maximum lifetime', () => {
    const bytes = encodeMapRequest({ ...base, protocol: 'UDP', lifetimeSeconds: 4_294_967_295 });

    expect(bytes[36]).toBe(17);
    expect([...bytes.slice(4, 8)]).toEqual([255, 255, 255, 255]);
  });

  it('writes a delete as lifetime 0 with zero suggestions', () => {
    const bytes = encodeMapRequest({
      ...base,
      suggestedExternalPort: 0,
      suggestedExternalAddress: '::',
      lifetimeSeconds: 0,
    });

    expect([...bytes.slice(4, 8)]).toEqual([0, 0, 0, 0]);
    expect([...bytes.slice(42, 44)]).toEqual([0, 0]);
    expect([...bytes.slice(44, 60)]).toEqual(ZERO_IPV6);
  });

  it('writes IPv6 client and suggested addresses unchanged', () => {
    const bytes = encodeMapRequest({
      ...base,
      clientAddress: '2001:db8::5',
      suggestedExternalAddress: '2001:db8::99',
    });

    expect([...bytes.slice(8, 24)]).toEqual(ipv6(0x2001, 0xdb8, 0, 0, 0, 0, 0, 5));
    expect([...bytes.slice(44, 60)]).toEqual(ipv6(0x2001, 0xdb8, 0, 0, 0, 0, 0, 0x99));
    expect(bytes).toHaveLength(60);
  });

  it('rejects a nonce that is not 12 bytes', () => {
    expect(() => encodeMapRequest({ ...base, nonce: new Uint8Array(11) })).toThrow(/12 bytes/);
  });
});

describe('decodeResponse', () => {
  const reply = mapReply({
    nonce: [...NONCE],
    protocol: 6,
    internalPort: 8080,
    externalPort: 8081,
    externalAddress: mapped(203, 0, 113, 7),
    lifetime: 1800,
    epoch: 4242,
  });

  it('decodes a MAP reply and exposes the data after the header', () => {
    const decoded = decodeResponse(reply);

    expect(decoded).toMatchObject({
      kind: 'response',
      opcode: 1,
      resultCode: 0,
      lifetimeSeconds: 1800,
      epochSeconds: 4242,
    });
    expect(decoded?.kind === 'response' && decoded.data).toHaveLength(36);
  });

  it('decodes an ANNOUNCE reply with no data', () => {
    expect(decodeResponse(announceReply({ epoch: 9 }))).toMatchObject({
      kind: 'response',
      opcode: 0,
      epochSeconds: 9,
      data: new Uint8Array(0),
    });
  });

  it('decodes an error reply and its lifetime', () => {
    expect(decodeResponse(announceReply({ epoch: 9, resultCode: 8, lifetime: 30 }))).toMatchObject({
      resultCode: 8,
      lifetimeSeconds: 30,
    });
  });

  it('recognizes a NAT-PMP unsupported version reply of 8 bytes', () => {
    expect(decodeResponse(natPmpUnsupportedVersionReply(5))).toEqual({
      kind: 'unsupportedVersion',
      version: 0,
    });
  });

  it('recognizes result code 1 in a version 2 header too', () => {
    expect(decodeResponse(announceReply({ epoch: 1, resultCode: 1 }))).toEqual({
      kind: 'unsupportedVersion',
      version: 2,
    });
  });

  it('rejects everything that cannot be a version 2 reply', () => {
    const copy = (change: (bytes: Uint8Array) => void): Uint8Array => {
      const bytes = reply.slice();
      change(bytes);
      return bytes;
    };
    const cases: Uint8Array[] = [
      new Uint8Array(0),
      Uint8Array.of(2, 0x81, 0),
      copy((bytes) => (bytes[0] = 1)),
      copy((bytes) => (bytes[0] = 3)),
      copy((bytes) => (bytes[1] = 0x01)),
      reply.slice(0, 23),
      reply.slice(0, 58),
      new Uint8Array(1104).fill(0).map((_, index) => (index === 0 ? 2 : index === 1 ? 0x81 : 0)),
    ];

    for (const bytes of cases) {
      expect(decodeResponse(bytes)).toBeUndefined();
    }
  });

  it('accepts the largest allowed packet', () => {
    const bytes = new Uint8Array(1100);
    bytes[0] = 2;
    bytes[1] = 0x81;

    expect(decodeResponse(bytes)).toMatchObject({ kind: 'response', opcode: 1 });
  });

  it('does not alias the datagram buffer', () => {
    const bytes = reply.slice();
    const decoded = decodeResponse(bytes);
    bytes.fill(0xee);

    expect(decoded?.kind === 'response' && decoded.data[0]).toBe(1);
  });
});

describe('decodeMapData', () => {
  it('reads the nonce, protocol number, ports, and address', () => {
    const decoded = decodeResponse(
      mapReply({
        nonce: [...NONCE],
        protocol: 17,
        internalPort: 9,
        externalPort: 10,
        externalAddress: mapped(1, 2, 3, 4),
        lifetime: 1,
        epoch: 1,
      }),
    );

    expect(decoded?.kind === 'response' && decodeMapData(decoded.data)).toEqual({
      nonce: NONCE,
      protocolNumber: 17,
      internalPort: 9,
      externalPort: 10,
      externalAddress: Uint8Array.from(mapped(1, 2, 3, 4)),
    });
  });

  it('returns undefined for fewer than 36 bytes', () => {
    expect(decodeMapData(new Uint8Array(35))).toBeUndefined();
  });
});

describe('nonceFromHex', () => {
  it('converts 24 lowercase hexadecimal characters', () => {
    expect(nonceFromHex('0102030405060708090a0b0c')).toEqual(NONCE);
  });

  it.each([
    undefined,
    '',
    '0102',
    '0102030405060708090a0b0cdd',
    '0102030405060708090A0B0C',
    'zz02030405060708090a0b0c',
  ])('rejects %j', (text) => {
    expect(nonceFromHex(text)).toBeUndefined();
  });
});
