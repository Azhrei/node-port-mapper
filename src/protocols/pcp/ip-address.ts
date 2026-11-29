import { isIPv4, isIPv6 } from 'node:net';
import { PortMappingError, PortMappingErrorCode } from '../../errors/port-mapping-error.js';

/** Length of an address field on the wire. IPv4 is carried as an IPv4-mapped IPv6 address. */
export const ADDRESS_LENGTH = 16;

function invalid(text: string): PortMappingError {
  return new PortMappingError(
    PortMappingErrorCode.INVALID_ARGUMENT,
    `not an IP address without a zone: ${text}`,
  );
}

function parseIPv4(text: string): number[] {
  return text.split('.').map((part) => Number(part));
}

function parseIPv6(text: string): number[] {
  // Node accepts embedded dotted quads. Turn them into two hexadecimal groups first.
  let source = text;
  const lastColon = source.lastIndexOf(':');
  const tail = source.slice(lastColon + 1);
  if (tail.includes('.')) {
    const [a = 0, b = 0, c = 0, d = 0] = parseIPv4(tail);
    source = `${source.slice(0, lastColon + 1)}${(a * 256 + b).toString(16)}:${(c * 256 + d).toString(16)}`;
  }

  const halves = source.split('::');
  const groupsOf = (part: string): number[] =>
    part === '' ? [] : part.split(':').map((group) => parseInt(group, 16));
  const head = groupsOf(halves[0] ?? '');
  const rest = halves.length === 2 ? groupsOf(halves[1] ?? '') : [];
  const missing = 8 - head.length - rest.length;
  const groups =
    halves.length === 2 ? [...head, ...new Array<number>(missing).fill(0), ...rest] : head;

  return groups.flatMap((group) => [(group >> 8) & 0xff, group & 0xff]);
}

/**
 * Converts the text form of an IPv4 or IPv6 address to the 16 byte wire form.
 * IPv4 becomes an IPv4-mapped address. Zone identifiers are rejected.
 */
export function toPcpBytes(address: string): Uint8Array {
  if (isIPv4(address)) {
    return Uint8Array.of(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, ...parseIPv4(address));
  }
  if (isIPv6(address) && !address.includes('%')) {
    return Uint8Array.from(parseIPv6(address));
  }
  throw invalid(address);
}

function isIPv4Mapped(bytes: Uint8Array): boolean {
  for (let index = 0; index < 10; index += 1) {
    if (bytes[index] !== 0) {
      return false;
    }
  }
  return bytes[10] === 0xff && bytes[11] === 0xff;
}

/** Converts a 16 byte wire address to dotted IPv4 for mapped addresses, otherwise to compressed IPv6. */
export function fromPcpBytes(bytes: Uint8Array): string {
  if (bytes.length !== ADDRESS_LENGTH) {
    throw invalid(`${String(bytes.length)} bytes`);
  }
  if (isIPv4Mapped(bytes)) {
    return `${String(bytes[12])}.${String(bytes[13])}.${String(bytes[14])}.${String(bytes[15])}`;
  }

  const groups: number[] = [];
  for (let index = 0; index < ADDRESS_LENGTH; index += 2) {
    groups.push(((bytes[index] ?? 0) << 8) | (bytes[index + 1] ?? 0));
  }

  // Compress the first longest run of at least two zero groups.
  let bestStart = -1;
  let bestLength = 0;
  for (let start = 0; start < groups.length;) {
    if (groups[start] !== 0) {
      start += 1;
      continue;
    }
    let end = start;
    while (end < groups.length && groups[end] === 0) {
      end += 1;
    }
    if (end - start > bestLength) {
      bestStart = start;
      bestLength = end - start;
    }
    start = end;
  }

  const hex = (slice: number[]): string => slice.map((group) => group.toString(16)).join(':');
  if (bestLength < 2) {
    return hex(groups);
  }
  return `${hex(groups.slice(0, bestStart))}::${hex(groups.slice(bestStart + bestLength))}`;
}

/** The all-zeros address of the family, written as RFC 6887 section 5 requires. */
export function unspecifiedAddress(family: 4 | 6): string {
  return family === 4 ? '0.0.0.0' : '::';
}

/** True for `::` and for the IPv4 all-zeros address `::ffff:0:0`. */
export function isUnspecified(bytes: Uint8Array): boolean {
  if (bytes.length !== ADDRESS_LENGTH) {
    return false;
  }
  if (isIPv4Mapped(bytes)) {
    return bytes[12] === 0 && bytes[13] === 0 && bytes[14] === 0 && bytes[15] === 0;
  }
  return bytes.every((byte) => byte === 0);
}

/**
 * True when an IPv6 address may be the source of a PCP request. RFC 6887 section 8.4 says the
 * source should be a globally reachable address, so loopback, link-local (`fe80::/10`),
 * unique local (`fc00::/7`), multicast, and unspecified addresses are not.
 */
export function isGlobalIPv6(bytes: Uint8Array): boolean {
  const first = bytes[0] ?? 0;
  const second = bytes[1] ?? 0;
  if (bytes.every((byte) => byte === 0)) {
    return false;
  }
  const loopback = bytes.slice(0, 15).every((byte) => byte === 0) && bytes[15] === 1;
  if (loopback) {
    return false;
  }
  if (first === 0xff) {
    return false;
  }
  if (first === 0xfe && (second & 0xc0) === 0x80) {
    return false;
  }
  return (first & 0xfe) !== 0xfc;
}
