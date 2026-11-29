import { describe, expect, it } from 'vitest';
import {
  decodeResponse,
  encodeMapRequest,
  encodePublicAddressRequest,
} from '../src/protocols/nat-pmp/codec.js';
import {
  mapReply,
  publicAddressReply,
  unsupportedVersionReply,
} from './doubles/nat-pmp-packets.js';

describe('encodePublicAddressRequest', () => {
  it('is version 0 and opcode 0', () => {
    expect(encodePublicAddressRequest()).toEqual(Uint8Array.of(0, 0));
  });
});

describe('encodeMapRequest', () => {
  it('encodes a UDP request with no preferred external port', () => {
    expect(
      encodeMapRequest({
        protocol: 'UDP',
        internalPort: 8080,
        suggestedExternalPort: 0,
        lifetimeSeconds: 3600,
      }),
    ).toEqual(Uint8Array.of(0, 1, 0, 0, 0x1f, 0x90, 0, 0, 0, 0, 0x0e, 0x10));
  });

  it('encodes a TCP request with a preferred port and the largest lifetime', () => {
    expect(
      encodeMapRequest({
        protocol: 'TCP',
        internalPort: 80,
        suggestedExternalPort: 8080,
        lifetimeSeconds: 4294967295,
      }),
    ).toEqual(Uint8Array.of(0, 2, 0, 0, 0, 80, 0x1f, 0x90, 0xff, 0xff, 0xff, 0xff));
  });

  it('encodes a delete as lifetime 0 and external port 0', () => {
    expect(
      encodeMapRequest({
        protocol: 'UDP',
        internalPort: 9000,
        suggestedExternalPort: 0,
        lifetimeSeconds: 0,
      }),
    ).toEqual(Uint8Array.of(0, 1, 0, 0, 0x23, 0x28, 0, 0, 0, 0, 0, 0));
  });
});

describe('decodeResponse', () => {
  it('decodes a public address reply', () => {
    expect(decodeResponse(publicAddressReply({ epoch: 256, address: [203, 0, 113, 7] }))).toEqual({
      kind: 'publicAddress',
      opcode: 128,
      epochSeconds: 256,
      address: '203.0.113.7',
    });
  });

  it('decodes UDP and TCP map replies', () => {
    const base = { epoch: 12345, internalPort: 8080, externalPort: 8081, lifetime: 3600 };

    expect(decodeResponse(mapReply({ opcode: 129, ...base }))).toEqual({
      kind: 'mapping',
      opcode: 129,
      epochSeconds: 12345,
      protocol: 'UDP',
      internalPort: 8080,
      externalPort: 8081,
      lifetimeSeconds: 3600,
    });
    expect(decodeResponse(mapReply({ opcode: 130, ...base }))).toMatchObject({
      kind: 'mapping',
      protocol: 'TCP',
    });
  });

  it('reads the epoch and lifetime as unsigned 32-bit numbers', () => {
    const reply = decodeResponse(
      mapReply({
        opcode: 129,
        epoch: 4294967295,
        internalPort: 1,
        externalPort: 65535,
        lifetime: 4294967295,
      }),
    );

    expect(reply).toMatchObject({
      epochSeconds: 4294967295,
      externalPort: 65535,
      lifetimeSeconds: 4294967295,
    });
  });

  it('decodes a full-size error reply as a failure', () => {
    expect(
      decodeResponse(
        mapReply({
          opcode: 129,
          resultCode: 2,
          epoch: 50,
          internalPort: 8080,
          externalPort: 0,
          lifetime: 0,
        }),
      ),
    ).toEqual({ kind: 'failure', opcode: 129, resultCode: 2, epochSeconds: 50 });
  });

  it('decodes a header-only error reply as a failure', () => {
    expect(decodeResponse(Uint8Array.of(0, 130, 0, 4, 0, 0, 0, 9))).toEqual({
      kind: 'failure',
      opcode: 130,
      resultCode: 4,
      epochSeconds: 9,
    });
  });

  it('decodes the 8-byte unsupported version reply whatever its opcode', () => {
    expect(decodeResponse(unsupportedVersionReply({ epoch: 77 }))).toEqual({
      kind: 'failure',
      opcode: 0,
      resultCode: 1,
      epochSeconds: 77,
    });
    expect(decodeResponse(unsupportedVersionReply({ epoch: 77, opcode: 128 }))).toMatchObject({
      kind: 'failure',
      opcode: 128,
      resultCode: 1,
    });
  });

  it('flags a successful reply that is too short for its type as malformed', () => {
    expect(decodeResponse(Uint8Array.of(0, 128, 0, 0, 0, 0, 0, 1))).toEqual({
      kind: 'malformed',
      opcode: 128,
    });
    expect(decodeResponse(Uint8Array.of(0, 130, 0, 0, 0, 0, 0, 1, 0, 80, 0, 80))).toEqual({
      kind: 'malformed',
      opcode: 130,
    });
  });

  it('ignores bytes after the documented fields', () => {
    const reply = Uint8Array.from([
      ...publicAddressReply({ epoch: 1, address: [10, 0, 0, 1] }),
      0xde,
      0xad,
    ]);

    expect(decodeResponse(reply)).toMatchObject({ kind: 'publicAddress', address: '10.0.0.1' });
  });

  it('decodes correctly from a view into a larger buffer', () => {
    const packet = publicAddressReply({ epoch: 5, address: [1, 2, 3, 4] });
    const padded = new Uint8Array(packet.length + 10);
    padded.set(packet, 4);

    expect(decodeResponse(padded.subarray(4, 4 + packet.length))).toMatchObject({
      kind: 'publicAddress',
      address: '1.2.3.4',
      epochSeconds: 5,
    });
  });

  it.each([
    ['shorter than the header', Uint8Array.of(0, 128, 0, 0, 0, 0, 0)],
    [
      'an unsupported version byte',
      Uint8Array.of(2, 129, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0),
    ],
    ['a request echoed back', Uint8Array.of(0, 1, 0, 0, 0x1f, 0x90, 0, 0, 0, 0, 0x0e, 0x10)],
    ['an unknown success opcode', Uint8Array.of(0, 131, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0)],
  ])('ignores %s', (_name, data) => {
    expect(decodeResponse(data)).toBeUndefined();
  });
});
