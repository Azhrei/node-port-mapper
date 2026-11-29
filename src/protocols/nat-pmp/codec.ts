import type { TransportProtocol } from '../../types/mapping.js';

/** Port the gateway listens on (RFC 6886 section 3). */
export const NAT_PMP_PORT = 5351;

export const OPCODE_PUBLIC_ADDRESS = 0;
export const OPCODE_MAP_UDP = 1;
export const OPCODE_MAP_TCP = 2;
/** Added to a request opcode to form the response opcode. */
export const RESPONSE_FLAG = 128;

const VERSION = 0;
const HEADER_LENGTH = 8;
const PUBLIC_ADDRESS_RESPONSE_LENGTH = 12;
const MAP_RESPONSE_LENGTH = 16;
const MAP_REQUEST_LENGTH = 12;

export interface MapRequestFields {
  readonly protocol: TransportProtocol;
  readonly internalPort: number;
  /** Zero means no preference. */
  readonly suggestedExternalPort: number;
  /** Zero together with a zero external port deletes the mapping. */
  readonly lifetimeSeconds: number;
}

export function mapOpcode(protocol: TransportProtocol): number {
  return protocol === 'TCP' ? OPCODE_MAP_TCP : OPCODE_MAP_UDP;
}

export function encodePublicAddressRequest(): Uint8Array {
  return Uint8Array.of(VERSION, OPCODE_PUBLIC_ADDRESS);
}

export function encodeMapRequest(fields: MapRequestFields): Uint8Array {
  const bytes = new Uint8Array(MAP_REQUEST_LENGTH);
  const view = new DataView(bytes.buffer);
  view.setUint8(0, VERSION);
  view.setUint8(1, mapOpcode(fields.protocol));
  // bytes 2 and 3 are reserved and stay zero
  view.setUint16(4, fields.internalPort);
  view.setUint16(6, fields.suggestedExternalPort);
  view.setUint32(8, fields.lifetimeSeconds);
  return bytes;
}

/** A reply with a non-zero result code. The body, if any, is not interpreted. */
export interface FailureResponse {
  readonly kind: 'failure';
  readonly opcode: number;
  readonly resultCode: number;
  readonly epochSeconds: number;
}

export interface PublicAddressResponse {
  readonly kind: 'publicAddress';
  readonly opcode: number;
  readonly epochSeconds: number;
  readonly address: string;
}

export interface MappingResponse {
  readonly kind: 'mapping';
  readonly opcode: number;
  readonly epochSeconds: number;
  readonly protocol: TransportProtocol;
  readonly internalPort: number;
  readonly externalPort: number;
  readonly lifetimeSeconds: number;
}

/** A successful reply of a known type that is too short to hold its fields. */
export interface MalformedResponse {
  readonly kind: 'malformed';
  readonly opcode: number;
}

export type NatPmpResponse =
  FailureResponse | PublicAddressResponse | MappingResponse | MalformedResponse;

/**
 * Decodes a datagram from a gateway.
 *
 * Returns `undefined` when the datagram is not a NAT-PMP response at all (too short to hold
 * the header, not version 0, or a success reply with an opcode this client does not know).
 * Bytes after the documented fields are ignored.
 */
export function decodeResponse(data: Uint8Array): NatPmpResponse | undefined {
  if (data.length < HEADER_LENGTH) {
    return undefined;
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (view.getUint8(0) !== VERSION) {
    return undefined;
  }
  const opcode = view.getUint8(1);
  const resultCode = view.getUint16(2);
  const epochSeconds = view.getUint32(4);

  if (resultCode !== 0) {
    return { kind: 'failure', opcode, resultCode, epochSeconds };
  }

  switch (opcode) {
    case RESPONSE_FLAG + OPCODE_PUBLIC_ADDRESS:
      if (data.length < PUBLIC_ADDRESS_RESPONSE_LENGTH) {
        return { kind: 'malformed', opcode };
      }
      return {
        kind: 'publicAddress',
        opcode,
        epochSeconds,
        address: [8, 9, 10, 11].map((offset) => String(view.getUint8(offset))).join('.'),
      };
    case RESPONSE_FLAG + OPCODE_MAP_UDP:
    case RESPONSE_FLAG + OPCODE_MAP_TCP:
      if (data.length < MAP_RESPONSE_LENGTH) {
        return { kind: 'malformed', opcode };
      }
      return {
        kind: 'mapping',
        opcode,
        epochSeconds,
        protocol: opcode === RESPONSE_FLAG + OPCODE_MAP_TCP ? 'TCP' : 'UDP',
        internalPort: view.getUint16(8),
        externalPort: view.getUint16(10),
        lifetimeSeconds: view.getUint32(12),
      };
    default:
      return undefined;
  }
}
