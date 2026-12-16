import { PortMappingError, PortMappingErrorCode } from '../../errors/port-mapping-error.js';
import type { DiagnosticNotes } from '../../diagnostics/trace-entry.js';
import type { NetworkTransport } from '../../network/transport.js';
import type { RetryPolicy } from '../../network/udp-exchange.js';
import type { Clock } from '../../time/clock.js';
import type { Scheduler } from '../../time/scheduler.js';
import type { GatewayTarget } from '../../types/gateway.js';
import { createMappingId } from '../../types/mapping-id.js';
import type {
  MappingRequest,
  NatProtocol,
  PortMapping,
  TransportProtocol,
} from '../../types/mapping.js';
import { validateMappingRequest } from '../../types/validation.js';
import type { CallOptions, ProtocolClient } from '../protocol-client.js';
import { FIREWALL_SERVICE_TYPES, type ServiceEndpoint } from './device-description.js';
import { ActionFault, UpnpGatewayAccess, failure, splitZone } from './upnp-gateway-access.js';

/** `WANIPv6FirewallControl:1` accepts 1 to 86400 seconds. */
const MAX_LEASE_SECONDS = 86_400;
const MAX_UNIQUE_ID = 65_535;
/** IANA protocol numbers, which is what the service takes. */
const PROTOCOL_NUMBERS: Readonly<Record<TransportProtocol, string>> = { TCP: '6', UDP: '17' };

export interface UpnpPinholeClientOptions {
  readonly transport: NetworkTransport;
  readonly clock: Clock;
  readonly scheduler: Scheduler;
  /** Port the gateway listens on for SSDP searches. Defaults to 1900. */
  readonly ssdpPort?: number;
  /** Schedule for discovery. Defaults to 1 second initial wait and 3 attempts. */
  readonly probeRetry?: RetryPolicy;
  /** Limit for each HTTP request, in milliseconds. Defaults to 5000. */
  readonly httpTimeoutMs?: number;
  /** Where to explain refusals and report who answered. See `design/diagnostics.md`. */
  readonly diagnostics?: DiagnosticNotes;
}

/** What `GetFirewallStatus` reports. */
export interface FirewallStatus {
  readonly firewallEnabled: boolean;
  readonly inboundPinholeAllowed: boolean;
}

function clampLease(seconds: number): number {
  return Math.min(Math.max(seconds, 1), MAX_LEASE_SECONDS);
}

function isGlobalUnicast(address: string): boolean {
  const first = splitZone(address).host.split(':', 1)[0] ?? '';
  const value = first === '' ? 0 : Number.parseInt(first, 16);
  return value >= 0x2000 && value <= 0x3fff;
}

function parseBoolean(value: string | undefined): boolean | undefined {
  return value === '1' ? true : value === '0' ? false : undefined;
}

/**
 * IPv6 firewall pinholes over UPnP (`WANIPv6FirewallControl:1`), through the injected
 * transport. IPv6 has no NAT, so a pinhole lets inbound traffic reach one port of one host
 * that already has a global address. See `design/upnp-ipv6-pinhole.md`.
 *
 * A pinhole is a `PortMapping` whose `externalPort` equals its `internalPort`, whose
 * `externalAddress` is the host address, and whose `protocolData` names the pinhole.
 */
export class UpnpPinholeClient implements ProtocolClient {
  readonly natProtocol: NatProtocol = 'upnp';

  private readonly clock: Clock;
  private readonly access: UpnpGatewayAccess;

  constructor(options: UpnpPinholeClientOptions) {
    this.clock = options.clock;
    this.access = new UpnpGatewayAccess({
      transport: options.transport,
      scheduler: options.scheduler,
      serviceTypes: FIREWALL_SERVICE_TYPES,
      family: 6,
      ...(options.diagnostics === undefined ? {} : { diagnostics: options.diagnostics }),
      ...(options.ssdpPort === undefined ? {} : { ssdpPort: options.ssdpPort }),
      ...(options.probeRetry === undefined ? {} : { probeRetry: options.probeRetry }),
      ...(options.httpTimeoutMs === undefined ? {} : { httpTimeoutMs: options.httpTimeoutMs }),
    });
  }

  /**
   * Resolves true when the gateway offers the firewall service and reports that the firewall
   * is enabled and inbound pinholes are allowed. Resolves false for silence, no such service,
   * an answer that fails a safety rule, a firewall that is off or forbids pinholes, and any
   * IPv4 target.
   */
  async probe(target: GatewayTarget, options: CallOptions = {}): Promise<boolean> {
    if (!this.access.matchesFamily(target)) {
      return false;
    }
    try {
      const endpoint = await this.access.discover(target, options.signal, true);
      if (endpoint === undefined) {
        return false;
      }
      const status = await this.readStatus(target, endpoint, options.signal);
      return status.firewallEnabled && status.inboundPinholeAllowed;
    } catch (error) {
      if (
        error instanceof ActionFault ||
        (error instanceof PortMappingError &&
          (error.code === PortMappingErrorCode.NETWORK_TIMEOUT ||
            error.code === PortMappingErrorCode.INVALID_RESPONSE ||
            error.code === PortMappingErrorCode.NETWORK_ERROR ||
            error.code === PortMappingErrorCode.ROUTER_ERROR))
      ) {
        return false;
      }
      throw this.access.toPortMappingError(error);
    }
  }

  /** Reads `GetFirewallStatus`. */
  async getFirewallStatus(
    target: GatewayTarget,
    options: CallOptions = {},
  ): Promise<FirewallStatus> {
    this.requireIPv6(target);
    try {
      return await this.access.withEndpoint(target, undefined, options.signal, (endpoint) =>
        this.readStatus(target, endpoint, options.signal),
      );
    } catch (error) {
      throw this.access.toPortMappingError(error);
    }
  }

  async addMapping(
    target: GatewayTarget,
    request: MappingRequest,
    options: CallOptions = {},
  ): Promise<PortMapping> {
    validateMappingRequest(request);
    this.requireIPv6(target);
    if (request.externalPort !== undefined && request.externalPort !== request.internalPort) {
      throw new PortMappingError(
        PortMappingErrorCode.INVALID_ARGUMENT,
        'a pinhole has no translation, so externalPort must equal internalPort when given',
      );
    }
    if (!isGlobalUnicast(target.interfaceAddress)) {
      throw new PortMappingError(
        PortMappingErrorCode.INVALID_ARGUMENT,
        `a pinhole needs a global unicast address, got ${target.interfaceAddress}`,
      );
    }
    const lease = clampLease(request.lifetimeSeconds);
    try {
      return await this.access.withEndpoint(target, undefined, options.signal, async (endpoint) => {
        const uniqueId = await this.addPinhole(
          target,
          endpoint,
          request.protocol,
          request.internalPort,
          lease,
          options.signal,
        );
        return this.buildMapping(target, endpoint, {
          protocol: request.protocol,
          port: request.internalPort,
          lifetimeSeconds: lease,
          uniqueId,
          description: request.description,
        });
      });
    } catch (error) {
      throw this.access.toPortMappingError(error);
    }
  }

  /**
   * Extends the pinhole with `UpdatePinhole`. If the gateway no longer knows it (error 704),
   * the pinhole is added again with the same values, which gives it a new `UniqueID`.
   */
  async renewMapping(mapping: PortMapping, options: CallOptions = {}): Promise<PortMapping> {
    this.requirePinhole(mapping);
    const lease = clampLease(mapping.lifetimeSeconds);
    try {
      return await this.access.withEndpoint(
        mapping.target,
        this.access.endpointOf(mapping),
        options.signal,
        async (endpoint) => {
          let uniqueId = this.uniqueIdOf(mapping);
          try {
            await this.access.callAction(
              mapping.target,
              endpoint,
              'UpdatePinhole',
              [
                ['UniqueID', String(uniqueId)],
                ['NewLeaseTime', String(lease)],
              ],
              options.signal,
            );
          } catch (error) {
            if (!(error instanceof ActionFault && error.fault.errorCode === 704)) {
              throw error;
            }
            uniqueId = await this.addPinhole(
              mapping.target,
              endpoint,
              mapping.protocol,
              mapping.internalPort,
              lease,
              options.signal,
            );
          }
          return this.buildMapping(mapping.target, endpoint, {
            protocol: mapping.protocol,
            port: mapping.internalPort,
            lifetimeSeconds: lease,
            uniqueId,
            description: mapping.description,
          });
        },
      );
    } catch (error) {
      throw this.access.toPortMappingError(error);
    }
  }

  /** Deletes the pinhole. One the gateway no longer knows (error 704) counts as success. */
  async removeMapping(mapping: PortMapping, options: CallOptions = {}): Promise<void> {
    this.requirePinhole(mapping);
    const uniqueId = this.uniqueIdOf(mapping);
    try {
      await this.access.withEndpoint(
        mapping.target,
        this.access.endpointOf(mapping),
        options.signal,
        async (endpoint) => {
          try {
            await this.access.callAction(
              mapping.target,
              endpoint,
              'DeletePinhole',
              [['UniqueID', String(uniqueId)]],
              options.signal,
            );
          } catch (error) {
            if (!(error instanceof ActionFault && error.fault.errorCode === 704)) {
              throw error;
            }
          }
        },
      );
    } catch (error) {
      throw this.access.toPortMappingError(error);
    }
  }

  /**
   * Asks the gateway whether traffic has passed through the pinhole (`CheckPinholeWorking`).
   * Error 709, no traffic yet, is the answer `false`. Gateways that do not implement this
   * optional action reject with `UNSUPPORTED_PROTOCOL`.
   */
  async checkPinholeWorking(mapping: PortMapping, options: CallOptions = {}): Promise<boolean> {
    this.requirePinhole(mapping);
    const uniqueId = this.uniqueIdOf(mapping);
    try {
      return await this.access.withEndpoint(
        mapping.target,
        this.access.endpointOf(mapping),
        options.signal,
        async (endpoint) => {
          try {
            const values = await this.access.callAction(
              mapping.target,
              endpoint,
              'CheckPinholeWorking',
              [['UniqueID', String(uniqueId)]],
              options.signal,
            );
            const working = parseBoolean(values['IsWorking']);
            if (working === undefined) {
              throw failure(
                PortMappingErrorCode.INVALID_RESPONSE,
                'the gateway did not report whether the pinhole works',
              );
            }
            return working;
          } catch (error) {
            if (error instanceof ActionFault && error.fault.errorCode === 709) {
              return false;
            }
            throw error;
          }
        },
      );
    } catch (error) {
      throw this.access.toPortMappingError(error);
    }
  }

  private async readStatus(
    target: GatewayTarget,
    endpoint: ServiceEndpoint,
    signal: AbortSignal | undefined,
  ): Promise<FirewallStatus> {
    const values = await this.access.callAction(target, endpoint, 'GetFirewallStatus', [], signal);
    const firewallEnabled = parseBoolean(values['FirewallEnabled']);
    const inboundPinholeAllowed = parseBoolean(values['InboundPinholeAllowed']);
    if (firewallEnabled === undefined || inboundPinholeAllowed === undefined) {
      throw failure(
        PortMappingErrorCode.INVALID_RESPONSE,
        'the gateway did not report a usable firewall status',
      );
    }
    return { firewallEnabled, inboundPinholeAllowed };
  }

  /** `AddPinhole` with every remote field wildcarded. Returns the `UniqueID`. */
  private async addPinhole(
    target: GatewayTarget,
    endpoint: ServiceEndpoint,
    protocol: TransportProtocol,
    internalPort: number,
    lease: number,
    signal: AbortSignal | undefined,
  ): Promise<number> {
    const values = await this.access.callAction(
      target,
      endpoint,
      'AddPinhole',
      [
        ['RemoteHost', ''],
        ['RemotePort', '0'],
        ['InternalClient', splitZone(target.interfaceAddress).host],
        ['InternalPort', String(internalPort)],
        ['Protocol', PROTOCOL_NUMBERS[protocol]],
        ['LeaseTime', String(lease)],
      ],
      signal,
    );
    const text = values['UniqueID'];
    const uniqueId = text !== undefined && /^\d+$/.test(text) ? Number(text) : Number.NaN;
    if (!Number.isInteger(uniqueId) || uniqueId > MAX_UNIQUE_ID) {
      throw failure(
        PortMappingErrorCode.INVALID_RESPONSE,
        'the gateway did not report a usable pinhole id',
      );
    }
    return uniqueId;
  }

  private buildMapping(
    target: GatewayTarget,
    endpoint: ServiceEndpoint,
    fields: {
      protocol: TransportProtocol;
      port: number;
      lifetimeSeconds: number;
      uniqueId: number;
      description: string | undefined;
    },
  ): PortMapping {
    const createdAtMs = this.clock.nowMs();
    return {
      id: createMappingId({
        natProtocol: 'upnp',
        gatewayAddress: target.gatewayAddress,
        protocol: fields.protocol,
        externalPort: fields.port,
      }),
      natProtocol: 'upnp',
      target: { interfaceAddress: target.interfaceAddress, gatewayAddress: target.gatewayAddress },
      protocol: fields.protocol,
      internalPort: fields.port,
      externalPort: fields.port,
      externalAddress: splitZone(target.interfaceAddress).host,
      lifetimeSeconds: fields.lifetimeSeconds,
      createdAtMs,
      expiresAtMs: createdAtMs + fields.lifetimeSeconds * 1000,
      ...(fields.description === undefined ? {} : { description: fields.description }),
      protocolData: {
        kind: 'pinhole',
        uniqueId: String(fields.uniqueId),
        controlUrl: endpoint.controlUrl,
        serviceType: endpoint.serviceType,
      },
    };
  }

  private requireIPv6(target: GatewayTarget): void {
    if (!this.access.matchesFamily(target)) {
      throw failure(
        PortMappingErrorCode.UNSUPPORTED_PROTOCOL,
        'UPnP pinholes need an IPv6 interface and gateway',
      );
    }
  }

  private requirePinhole(mapping: PortMapping): void {
    if (mapping.natProtocol !== 'upnp' || mapping.protocolData?.['kind'] !== 'pinhole') {
      throw new PortMappingError(
        PortMappingErrorCode.INVALID_ARGUMENT,
        `mapping ${mapping.id} is not a UPnP pinhole`,
      );
    }
    this.requireIPv6(mapping.target);
  }

  private uniqueIdOf(mapping: PortMapping): number {
    const text = mapping.protocolData?.['uniqueId'];
    const uniqueId = text !== undefined && /^\d+$/.test(text) ? Number(text) : Number.NaN;
    if (!Number.isInteger(uniqueId) || uniqueId > MAX_UNIQUE_ID) {
      throw new PortMappingError(
        PortMappingErrorCode.INVALID_ARGUMENT,
        `mapping ${mapping.id} has no usable pinhole id`,
      );
    }
    return uniqueId;
  }
}
