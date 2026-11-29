import { PortMappingError, PortMappingErrorCode } from '../../errors/port-mapping-error.js';
import type { TransportProtocol } from '../../types/mapping.js';
import { ADDRESS_LENGTH, fromPcpBytes, toPcpBytes } from './ip-address.js';

/** Port the gateway listens on (RFC 6887 section 19.1). */
export const PCP_PORT = 5351;

export const PCP_VERSION = 2;
export const OPCODE_ANNOUNCE = 0;
export const OPCODE_MAP = 1;
/** Set in the second byte of every reply. */
export const RESPONSE_BIT = 0x80;
/** Result code 1, which is also what a NAT-PMP only gateway answers with. */
export const RESULT_UNSUPP_VERSION = 1;

export const HEADER_LENGTH = 24;
export const MAP_DATA_LENGTH = 36;
export const NONCE_LENGTH = 12;
/** RFC 6887 section 7.1. */
export const MAX_PACKET_LENGTH = 1100;

const PROTOCOL_NUMBER: Readonly<Record<TransportProtocol, number>> = { TCP: 6, UDP: 17 };

export interface MapRequestFields {
  /** The source address of the request, as text. */
  readonly clientAddress: string;
  readonly nonce: Uint8Array;
  readonly protocol: TransportProtocol;
  readonly internalPort: number;
  /** Zero means no preference. */
  readonly suggestedExternalPort: number;
  /** The all-zeros address of the family means no preference. */
  readonly suggestedExternalAddress: string;
  /** Zero deletes the mapping. */
  readonly lifetimeSeconds: number;
}

export function protocolNumber(protocol: TransportProtocol): number {
  return PROTOCOL_NUMBER[protocol];
}

function writeHeader(
  view: DataView,
  bytes: Uint8Array,
  opcode: number,
  lifetimeSeconds: number,
  clientAddress: string,
): void {
  view.setUint8(0, PCP_VERSION);
  view.setUint8(1, opcode);
  // bytes 2 and 3 are reserved and stay zero
  view.setUint32(4, lifetimeSeconds);
  bytes.set(toPcpBytes(clientAddress), 8);
}

/** An ANNOUNCE request: a header with opcode 0, lifetime 0 and no data. */
export function encodeAnnounce(clientAddress: string): Uint8Array {
  const bytes = new Uint8Array(HEADER_LENGTH);
  writeHeader(new DataView(bytes.buffer), bytes, OPCODE_ANNOUNCE, 0, clientAddress);
  return bytes;
}

export function encodeMapRequest(fields: MapRequestFields): Uint8Array {
  if (fields.nonce.length !== NONCE_LENGTH) {
    throw new PortMappingError(
      PortMappingErrorCode.INVALID_ARGUMENT,
      `a PCP nonce is ${String(NONCE_LENGTH)} bytes, got ${String(fields.nonce.length)}`,
    );
  }
  const bytes = new Uint8Array(HEADER_LENGTH + MAP_DATA_LENGTH);
  const view = new DataView(bytes.buffer);
  writeHeader(view, bytes, OPCODE_MAP, fields.lifetimeSeconds, fields.clientAddress);

  const data = HEADER_LENGTH;
  bytes.set(fields.nonce, data);
  view.setUint8(data + 12, protocolNumber(fields.protocol));
  // three reserved bytes follow
  view.setUint16(data + 16, fields.internalPort);
  view.setUint16(data + 18, fields.suggestedExternalPort);
  bytes.set(toPcpBytes(fields.suggestedExternalAddress), data + 20);
  return bytes;
}

/** A reply that this client can interpret. `data` is everything after the 24 byte header. */
export interface PcpResponse {
  readonly kind: 'response';
  readonly opcode: number;
  readonly resultCode: number;
  readonly lifetimeSeconds: number;
  readonly epochSeconds: number;
  readonly data: Uint8Array;
}

/**
 * A reply with result code 1. A NAT-PMP only gateway sends an 8 byte version 0 reply, so
 * this is recognized before the length and version checks that apply to every other reply.
 */
export interface UnsupportedVersionResponse {
  readonly kind: 'unsupportedVersion';
  /** The version in the reply. Zero means a NAT-PMP gateway. */
  readonly version: number;
}

export type DecodedResponse = PcpResponse | UnsupportedVersionResponse;

/**
 * Decodes a datagram, or returns `undefined` if it cannot be a PCP reply: no response bit,
 * wrong version, bad length (RFC 6887 section 8).
 */
export function decodeResponse(data: Uint8Array): DecodedResponse | undefined {
  if (data.length < 4) {
    return undefined;
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const version = view.getUint8(0);
  const flagsAndOpcode = view.getUint8(1);
  if ((flagsAndOpcode & RESPONSE_BIT) === 0) {
    return undefined;
  }
  const resultCode = view.getUint8(3);
  if (resultCode === RESULT_UNSUPP_VERSION) {
    return { kind: 'unsupportedVersion', version };
  }
  if (
    version !== PCP_VERSION ||
    data.length < HEADER_LENGTH ||
    data.length > MAX_PACKET_LENGTH ||
    data.length % 4 !== 0
  ) {
    return undefined;
  }
  return {
    kind: 'response',
    opcode: flagsAndOpcode & ~RESPONSE_BIT,
    resultCode,
    lifetimeSeconds: view.getUint32(4),
    epochSeconds: view.getUint32(8),
    data: data.slice(HEADER_LENGTH),
  };
}

export interface MapData {
  readonly nonce: Uint8Array;
  readonly protocolNumber: number;
  readonly internalPort: number;
  readonly externalPort: number;
  /** The raw 16 byte field. Use `fromPcpBytes` to read it. */
  readonly externalAddress: Uint8Array;
}

/** Reads the MAP data of a reply, or returns `undefined` if it is shorter than 36 bytes. */
export function decodeMapData(data: Uint8Array): MapData | undefined {
  if (data.length < MAP_DATA_LENGTH) {
    return undefined;
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return {
    nonce: data.slice(0, NONCE_LENGTH),
    protocolNumber: view.getUint8(12),
    internalPort: view.getUint16(16),
    externalPort: view.getUint16(18),
    externalAddress: data.slice(20, 20 + ADDRESS_LENGTH),
  };
}

/** Text for the external address field of a MAP reply. */
export function externalAddressText(data: MapData): string {
  return fromPcpBytes(data.externalAddress);
}

/** Converts 24 hexadecimal characters back to a nonce, or returns `undefined`. */
export function nonceFromHex(text: string | undefined): Uint8Array | undefined {
  if (text === undefined || !/^[0-9a-f]{24}$/.test(text)) {
    return undefined;
  }
  const bytes = new Uint8Array(NONCE_LENGTH);
  for (let index = 0; index < NONCE_LENGTH; index += 1) {
    bytes[index] = parseInt(text.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}
