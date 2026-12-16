import type { GatewayTarget } from '../types/gateway.js';
import type { MappingRequest, NatProtocol, PortMapping } from '../types/mapping.js';

export interface CallOptions {
  readonly signal?: AbortSignal;
}

/**
 * The contract implemented by the NAT-PMP, PCP, and UPnP clients.
 *
 * Failures reject with `PortMappingError`. Retry and timeout schedules are internal to
 * each client. The only caller control is `signal`.
 */
export interface ProtocolClient {
  readonly natProtocol: NatProtocol;

  /**
   * Resolves true if the gateway answers this protocol and false if it does not answer
   * or answers with an unsupported version. Rejects only for abort, invalid input, or a
   * local transport failure, so probing several protocols never ends early because one
   * gateway is silent.
   */
  probe(target: GatewayTarget, options?: CallOptions): Promise<boolean>;

  /** Never resolves with a failed mapping. Rejects on any gateway-reported failure. */
  addMapping(
    target: GatewayTarget,
    request: MappingRequest,
    options?: CallOptions,
  ): Promise<PortMapping>;

  /** Extends the lease. The granted lifetime of the returned mapping may differ. */
  renewMapping(mapping: PortMapping, options?: CallOptions): Promise<PortMapping>;

  /** Resolves when the mapping is gone. Removing a mapping that is already gone succeeds. */
  removeMapping(mapping: PortMapping, options?: CallOptions): Promise<void>;

  /**
   * The external (public) address the gateway reports, asked for without creating a mapping.
   * Only protocols that can be asked implement it. Rejects when the gateway does not answer.
   */
  getExternalAddress?(target: GatewayTarget, options?: CallOptions): Promise<string>;

  /**
   * Compares two grants of the same mapping and tells whether the gateway lost its state in
   * between. Only protocols whose replies carry an epoch implement this.
   */
  hasGatewayReset?(previous: PortMapping, current: PortMapping): boolean;

  /** Only protocols that can enumerate implement this. UPnP can, PCP and NAT-PMP cannot. */
  listMappings?(target: GatewayTarget, options?: CallOptions): Promise<readonly PortMapping[]>;
}
