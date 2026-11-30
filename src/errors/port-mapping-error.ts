import type { NatProtocol } from '../types/mapping.js';

export const PortMappingErrorCode = {
  /** The caller passed an out-of-range port, lifetime, or address. */
  INVALID_ARGUMENT: 'INVALID_ARGUMENT',
  /** The `AbortSignal` fired. `cause` is the signal reason. */
  ABORTED: 'ABORTED',
  /** No usable reply within the protocol retry schedule. */
  NETWORK_TIMEOUT: 'NETWORK_TIMEOUT',
  /** A local socket or HTTP failure such as unreachable, refused, or reset. */
  NETWORK_ERROR: 'NETWORK_ERROR',
  /** The gateway replied with something malformed, mismatched, or from the wrong source. */
  INVALID_RESPONSE: 'INVALID_RESPONSE',
  /** The gateway does not support this protocol or version. */
  UNSUPPORTED_PROTOCOL: 'UNSUPPORTED_PROTOCOL',
  /** The gateway refused the request as unauthorized. */
  PERMISSION_DENIED: 'PERMISSION_DENIED',
  /** The requested external port is held by another mapping. */
  PORT_IN_USE: 'PORT_IN_USE',
  /** The gateway is out of resources or the client hit its mapping limit. */
  QUOTA_EXCEEDED: 'QUOTA_EXCEEDED',
  /** The operating system reports no default route, or no usable address on its interface. */
  GATEWAY_NOT_FOUND: 'GATEWAY_NOT_FOUND',
  /** Any other failure the gateway reported. The raw code is in `protocolCode`. */
  ROUTER_ERROR: 'ROUTER_ERROR',
} as const;

export type PortMappingErrorCode = (typeof PortMappingErrorCode)[keyof typeof PortMappingErrorCode];

export interface PortMappingErrorOptions {
  readonly cause?: unknown;
  readonly natProtocol?: NatProtocol;
  /** Raw PCP, NAT-PMP, or UPnP result code, kept for diagnostics. */
  readonly protocolCode?: number | string;
  /** How long the gateway says the failure will persist. A hold-down for retries. */
  readonly retryAfterSeconds?: number;
}

export class PortMappingError extends Error {
  readonly code: PortMappingErrorCode;
  // `declare` keeps these properties absent unless given. Plain optional fields would be
  // created as `undefined` under ES2022 class-field semantics, which breaks the
  // `exactOptionalPropertyTypes` contract.
  declare readonly natProtocol?: NatProtocol;
  declare readonly protocolCode?: number | string;
  declare readonly retryAfterSeconds?: number;

  constructor(code: PortMappingErrorCode, message: string, options: PortMappingErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'PortMappingError';
    this.code = code;
    if (options.natProtocol !== undefined) {
      this.natProtocol = options.natProtocol;
    }
    if (options.protocolCode !== undefined) {
      this.protocolCode = options.protocolCode;
    }
    if (options.retryAfterSeconds !== undefined) {
      this.retryAfterSeconds = options.retryAfterSeconds;
    }
  }
}
