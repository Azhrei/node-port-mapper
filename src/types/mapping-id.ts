import type { NatProtocol, TransportProtocol } from './mapping.js';

/** The fields that identify a mapping on a gateway. */
export interface MappingIdParts {
  readonly natProtocol: NatProtocol;
  readonly gatewayAddress: string;
  readonly protocol: TransportProtocol;
  readonly externalPort: number;
}

/**
 * Builds the deterministic id of a mapping, for example `pcp/192.168.1.1/TCP/8080`.
 *
 * The gateway address is lower-cased so equal IPv6 addresses written in different
 * cases produce the same id. The format is persisted by `MappingMemento`, so it must
 * not change without a migration.
 */
export function createMappingId(parts: MappingIdParts): string {
  const gateway = parts.gatewayAddress.toLowerCase();
  return `${parts.natProtocol}/${gateway}/${parts.protocol}/${String(parts.externalPort)}`;
}
