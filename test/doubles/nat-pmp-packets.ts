// Hand-built NAT-PMP packets, written independently of the codec so codec tests are not circular.

function u16(value: number): number[] {
  return [(value >> 8) & 0xff, value & 0xff];
}

function u32(value: number): number[] {
  return [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff];
}

/** Reply to a public address request. */
export function publicAddressReply(options: {
  epoch: number;
  address: readonly [number, number, number, number];
  resultCode?: number;
}): Uint8Array {
  return Uint8Array.from([
    0,
    128,
    ...u16(options.resultCode ?? 0),
    ...u32(options.epoch),
    ...options.address,
  ]);
}

/** Reply to a map request. `opcode` is the response opcode: 129 for UDP, 130 for TCP. */
export function mapReply(options: {
  opcode: number;
  epoch: number;
  internalPort: number;
  externalPort: number;
  lifetime: number;
  resultCode?: number;
}): Uint8Array {
  return Uint8Array.from([
    0,
    options.opcode,
    ...u16(options.resultCode ?? 0),
    ...u32(options.epoch),
    ...u16(options.internalPort),
    ...u16(options.externalPort),
    ...u32(options.lifetime),
  ]);
}

/** The 8-byte reply to a request with an unsupported version. */
export function unsupportedVersionReply(options: { epoch: number; opcode?: number }): Uint8Array {
  return Uint8Array.from([0, options.opcode ?? 0, ...u16(1), ...u32(options.epoch)]);
}
