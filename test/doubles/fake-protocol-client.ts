import type { CallOptions, ProtocolClient } from '../../src/protocols/protocol-client.js';
import type { Clock } from '../../src/time/clock.js';
import type { GatewayTarget } from '../../src/types/gateway.js';
import { createMappingId } from '../../src/types/mapping-id.js';
import type { MappingRequest, NatProtocol, PortMapping } from '../../src/types/mapping.js';

/** A grant like a cooperative gateway would make. */
export function grant(
  clock: Clock,
  natProtocol: NatProtocol,
  target: GatewayTarget,
  request: MappingRequest,
  externalPort = request.externalPort ?? request.internalPort,
): PortMapping {
  const now = clock.nowMs();
  return {
    id: createMappingId({
      natProtocol,
      gatewayAddress: target.gatewayAddress,
      protocol: request.protocol,
      externalPort,
    }),
    natProtocol,
    target,
    protocol: request.protocol,
    internalPort: request.internalPort,
    externalPort,
    lifetimeSeconds: request.lifetimeSeconds,
    createdAtMs: now,
    expiresAtMs: now + request.lifetimeSeconds * 1000,
    ...(request.description === undefined ? {} : { description: request.description }),
  };
}

/** The same mapping, granted again from now on. */
export function regrant(clock: Clock, mapping: PortMapping): PortMapping {
  const now = clock.nowMs();
  return { ...mapping, createdAtMs: now, expiresAtMs: now + mapping.lifetimeSeconds * 1000 };
}

/**
 * A `ProtocolClient` whose every answer a test can replace. By default it answers like a
 * cooperative gateway. Every call is recorded.
 */
export class FakeProtocolClient implements ProtocolClient {
  readonly calls: string[] = [];
  readonly adds: { target: GatewayTarget; request: MappingRequest; options?: CallOptions }[] = [];
  readonly renews: { mapping: PortMapping; options?: CallOptions }[] = [];
  readonly removes: { mapping: PortMapping; options?: CallOptions }[] = [];

  probeHandler: (target: GatewayTarget, options?: CallOptions) => Promise<boolean> = () =>
    Promise.resolve(true);
  addHandler: (
    target: GatewayTarget,
    request: MappingRequest,
    options?: CallOptions,
  ) => Promise<PortMapping>;
  renewHandler: (mapping: PortMapping, options?: CallOptions) => Promise<PortMapping>;
  removeHandler: (mapping: PortMapping, options?: CallOptions) => Promise<void> = () =>
    Promise.resolve();
  declare hasGatewayReset?: (previous: PortMapping, current: PortMapping) => boolean;

  constructor(
    readonly natProtocol: NatProtocol,
    private readonly clock: Clock,
  ) {
    this.addHandler = (target, request) =>
      Promise.resolve(grant(this.clock, this.natProtocol, target, request));
    this.renewHandler = (mapping) => Promise.resolve(regrant(this.clock, mapping));
  }

  probe(target: GatewayTarget, options?: CallOptions): Promise<boolean> {
    this.calls.push('probe');
    return this.probeHandler(target, options);
  }

  addMapping(
    target: GatewayTarget,
    request: MappingRequest,
    options?: CallOptions,
  ): Promise<PortMapping> {
    this.calls.push(`add:${request.protocol}:${String(request.internalPort)}`);
    this.adds.push({ target, request, ...(options === undefined ? {} : { options }) });
    return this.addHandler(target, request, options);
  }

  renewMapping(mapping: PortMapping, options?: CallOptions): Promise<PortMapping> {
    this.calls.push(`renew:${mapping.id}`);
    this.renews.push({ mapping, ...(options === undefined ? {} : { options }) });
    return this.renewHandler(mapping, options);
  }

  removeMapping(mapping: PortMapping, options?: CallOptions): Promise<void> {
    this.calls.push(`remove:${mapping.id}`);
    this.removes.push({ mapping, ...(options === undefined ? {} : { options }) });
    return this.removeHandler(mapping, options);
  }
}
