import { isIPv6 } from 'node:net';
import { PortMappingError, PortMappingErrorCode } from '../../errors/port-mapping-error.js';
import type { GatewayTarget } from '../../types/gateway.js';
import type { MappingRequest, NatProtocol, PortMapping } from '../../types/mapping.js';
import type { CallOptions, ProtocolClient } from '../protocol-client.js';
import { splitZone } from './upnp-gateway-access.js';
import type { UpnpClient } from './upnp-client.js';
import type { UpnpPinholeClient } from './upnp-pinhole-client.js';

/**
 * The one `upnp` client a `PortManager` sees. IPv4 targets go to the port mapping client and
 * IPv6 targets to the pinhole client, so the manager needs no knowledge of the difference.
 */
export class UpnpFamilyClient implements ProtocolClient {
  readonly natProtocol: NatProtocol = 'upnp';

  constructor(
    private readonly ipv4: UpnpClient,
    private readonly ipv6: UpnpPinholeClient,
  ) {}

  probe(target: GatewayTarget, options?: CallOptions): Promise<boolean> {
    return this.forTarget(target).probe(target, options);
  }

  addMapping(
    target: GatewayTarget,
    request: MappingRequest,
    options?: CallOptions,
  ): Promise<PortMapping> {
    return this.forTarget(target).addMapping(target, request, options);
  }

  renewMapping(mapping: PortMapping, options?: CallOptions): Promise<PortMapping> {
    return this.forTarget(mapping.target).renewMapping(mapping, options);
  }

  removeMapping(mapping: PortMapping, options?: CallOptions): Promise<void> {
    return this.forTarget(mapping.target).removeMapping(mapping, options);
  }

  /** IPv4 gateways list their port mappings. IPv6 pinholes cannot be listed. */
  listMappings(target: GatewayTarget, options?: CallOptions): Promise<readonly PortMapping[]> {
    if (this.isIPv6Target(target)) {
      return Promise.reject(
        new PortMappingError(
          PortMappingErrorCode.UNSUPPORTED_PROTOCOL,
          'the IPv6 firewall service has no way to list pinholes',
          { natProtocol: 'upnp' },
        ),
      );
    }
    return this.ipv4.listMappings(target, options);
  }

  /** The external address of an IPv4 gateway. An IPv6 host has no translated address. */
  getExternalAddress(target: GatewayTarget, options?: CallOptions): Promise<string> {
    return this.isIPv6Target(target)
      ? Promise.resolve(splitZone(target.interfaceAddress).host)
      : this.ipv4.getExternalAddress(target, options);
  }

  private isIPv6Target(target: GatewayTarget): boolean {
    return isIPv6(splitZone(target.gatewayAddress).host);
  }

  private forTarget(target: GatewayTarget): ProtocolClient {
    return this.isIPv6Target(target) ? this.ipv6 : this.ipv4;
  }
}
