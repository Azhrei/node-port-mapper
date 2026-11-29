// Hand-built PCP packets, written independently of the codec so codec tests are not circular.

export function u16(value: number): number[] {
  return [(value >> 8) & 0xff, value & 0xff];
}

export function u32(value: number): number[] {
  return [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff];
}

/** An IPv4 address as the 16 byte IPv4-mapped form. */
export function mapped(a: number, b: number, c: number, d: number): number[] {
  return [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, a, b, c, d];
}

/** Eight 16 bit groups as 16 bytes. */
export function ipv6(...groups: number[]): number[] {
  return groups.flatMap(u16);
}

export const ZERO_IPV6: number[] = new Array<number>(16).fill(0);

export interface MapReplyOptions {
  readonly nonce: readonly number[];
  readonly protocol: number;
  readonly internalPort: number;
  readonly externalPort: number;
  readonly externalAddress: readonly number[];
  readonly lifetime: number;
  readonly epoch: number;
  readonly resultCode?: number;
  readonly version?: number;
  /** The second byte, including the response bit. Defaults to the MAP response. */
  readonly flagsAndOpcode?: number;
}

/** A 60 byte MAP reply. */
export function mapReply(options: MapReplyOptions): Uint8Array {
  return Uint8Array.from([
    options.version ?? 2,
    options.flagsAndOpcode ?? 0x81,
    0,
    options.resultCode ?? 0,
    ...u32(options.lifetime),
    ...u32(options.epoch),
    ...new Array<number>(12).fill(0),
    ...options.nonce,
    options.protocol,
    0,
    0,
    0,
    ...u16(options.internalPort),
    ...u16(options.externalPort),
    ...options.externalAddress,
  ]);
}

/** A 24 byte ANNOUNCE reply. */
export function announceReply(options: {
  readonly epoch: number;
  readonly resultCode?: number;
  readonly lifetime?: number;
}): Uint8Array {
  return Uint8Array.from([
    2,
    0x80,
    0,
    options.resultCode ?? 0,
    ...u32(options.lifetime ?? 0),
    ...u32(options.epoch),
    ...new Array<number>(12).fill(0),
  ]);
}

/** What a NAT-PMP only gateway answers to a PCP request. */
export function natPmpUnsupportedVersionReply(epoch: number): Uint8Array {
  return Uint8Array.from([0, 128, 0, 1, ...u32(epoch)]);
}
