import type { GatewayTarget } from './gateway.js';

export type TransportProtocol = 'TCP' | 'UDP';
export type NatProtocol = 'pcp' | 'nat-pmp' | 'upnp';

/** What a caller asks a gateway for. */
export interface MappingRequest {
  /** 1 to 65535. */
  readonly internalPort: number;
  /** 1 to 65535. When omitted the gateway picks the external port. */
  readonly externalPort?: number;
  readonly protocol: TransportProtocol;
  /** Positive integer up to 4294967295. Zero is rejected, see design/core-types-and-interfaces.md. */
  readonly lifetimeSeconds: number;
  /** Used where the protocol carries a label (UPnP). */
  readonly description?: string;
}

/**
 * A mapping as granted by a gateway.
 *
 * Every field is a string, number, or plain object of those, so the value survives
 * `JSON.stringify` and `JSON.parse` unchanged. `MappingMemento` relies on this.
 */
export interface PortMapping {
  /** Deterministic, see `createMappingId`. */
  readonly id: string;
  readonly natProtocol: NatProtocol;
  readonly target: GatewayTarget;
  readonly protocol: TransportProtocol;
  readonly internalPort: number;
  /** The port the gateway actually granted. */
  readonly externalPort: number;
  /** Present when the gateway reports it. */
  readonly externalAddress?: string;
  /** The lifetime the gateway actually granted. */
  readonly lifetimeSeconds: number;
  /** Epoch milliseconds from the injected `Clock`. */
  readonly createdAtMs: number;
  /** `createdAtMs + lifetimeSeconds * 1000`. */
  readonly expiresAtMs: number;
  readonly description?: string;
  /** Protocol state needed to renew or delete later, for example the PCP nonce as hex. */
  readonly protocolData?: Readonly<Record<string, string>>;
}
