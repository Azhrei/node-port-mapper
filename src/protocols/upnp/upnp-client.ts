import { isIPv4 } from 'node:net';
import { PortMappingError, PortMappingErrorCode } from '../../errors/port-mapping-error.js';
import type { DiagnosticNotes } from '../../diagnostics/trace-entry.js';
import type { NetworkTransport } from '../../network/transport.js';
import type { RetryPolicy } from '../../network/udp-exchange.js';
import { randomFraction, type RandomSource } from '../../random/random-source.js';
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
import { WAN_SERVICE_TYPES, type ServiceEndpoint } from './device-description.js';
import { ActionFault, UpnpGatewayAccess, failure } from './upnp-gateway-access.js';

/** WANIPConnection:2 accepts 1 to 604800 seconds, and rewrites 0 to 604800 (IGD v2 section 2.5.16). */
const MAX_LEASE_SECONDS = 604_800;
const MAX_LIST_ENTRIES = 256;
const DEFAULT_DESCRIPTION = 'node-port-mapper';
/** Ports tried after a conflict when the caller named no external port. */
const FALLBACK_PORT_START = 49_152;
const FALLBACK_PORT_COUNT = 16_384;
const MAX_FALLBACK_TRIES = 3;
/** Marks a mapping that never expires, in a listing. */
const NEVER_EXPIRES_MS = Number.MAX_SAFE_INTEGER;

export interface UpnpClientOptions {
  readonly transport: NetworkTransport;
  readonly clock: Clock;
  readonly scheduler: Scheduler;
  /** Source of the fallback external ports. */
  readonly random: RandomSource;
  /** Port the gateway listens on for SSDP searches. Defaults to 1900. */
  readonly ssdpPort?: number;
  /** Schedule for discovery. Defaults to 1 second initial wait and 3 attempts. */
  readonly probeRetry?: RetryPolicy;
  /** Limit for each HTTP request, in milliseconds. Defaults to 5000. */
  readonly httpTimeoutMs?: number;
  /** Where to explain refusals and report who answered. See `design/diagnostics.md`. */
  readonly diagnostics?: DiagnosticNotes;
}

function serviceVersion(serviceType: string): number {
  return Number(serviceType.slice(serviceType.lastIndexOf(':') + 1));
}

function clampLease(seconds: number): number {
  return Math.min(Math.max(seconds, 1), MAX_LEASE_SECONDS);
}

interface AddOutcome {
  readonly externalPort: number;
  readonly leaseMode: 'timed' | 'permanent';
}

/**
 * UPnP Internet Gateway Device control (WANIPConnection v1 and v2, WANPPPConnection v1) over
 * the injected transport. IPv4 only.
 *
 * Unlike the other clients this one keeps state: the discovered control endpoint of each
 * gateway is cached in memory, so `addMapping` after a successful `probe` does not search again.
 */
export class UpnpClient implements ProtocolClient {
  readonly natProtocol: NatProtocol = 'upnp';

  private readonly clock: Clock;
  private readonly random: RandomSource;
  private readonly access: UpnpGatewayAccess;

  constructor(options: UpnpClientOptions) {
    this.clock = options.clock;
    this.random = options.random;
    this.access = new UpnpGatewayAccess({
      transport: options.transport,
      scheduler: options.scheduler,
      serviceTypes: WAN_SERVICE_TYPES,
      family: 4,
      ...(options.diagnostics === undefined ? {} : { diagnostics: options.diagnostics }),
      ...(options.ssdpPort === undefined ? {} : { ssdpPort: options.ssdpPort }),
      ...(options.probeRetry === undefined ? {} : { probeRetry: options.probeRetry }),
      ...(options.httpTimeoutMs === undefined ? {} : { httpTimeoutMs: options.httpTimeoutMs }),
    });
  }

  /**
   * Resolves true when the gateway answers a search, serves a description, and offers a WAN
   * connection service. Resolves false for silence, a description without such a service, or
   * an answer that fails a safety rule, including an IPv6 target.
   */
  async probe(target: GatewayTarget, options: CallOptions = {}): Promise<boolean> {
    if (!this.isIPv4Target(target)) {
      return false;
    }
    try {
      const endpoint = await this.access.discover(target, options.signal, true);
      return endpoint !== undefined;
    } catch (error) {
      if (
        error instanceof PortMappingError &&
        (error.code === PortMappingErrorCode.NETWORK_TIMEOUT ||
          error.code === PortMappingErrorCode.INVALID_RESPONSE)
      ) {
        return false;
      }
      throw error;
    }
  }

  async addMapping(
    target: GatewayTarget,
    request: MappingRequest,
    options: CallOptions = {},
  ): Promise<PortMapping> {
    validateMappingRequest(request);
    this.requireIPv4(target);
    const lease = clampLease(request.lifetimeSeconds);
    try {
      return await this.access.withEndpoint(target, undefined, options.signal, async (endpoint) => {
        const added = await this.addWithWorkarounds(
          target,
          endpoint,
          request,
          lease,
          options.signal,
        );
        const externalAddress = await this.tryExternalAddress(target, endpoint, options.signal);
        return this.buildMapping(target, endpoint, {
          protocol: request.protocol,
          internalPort: request.internalPort,
          externalPort: added.externalPort,
          lifetimeSeconds: lease,
          leaseMode: added.leaseMode,
          description: request.description,
          externalAddress,
        });
      });
    } catch (error) {
      throw this.access.toPortMappingError(error);
    }
  }

  /** Repeats `AddPortMapping` with the mapping's own values, which overwrites and extends it. */
  async renewMapping(mapping: PortMapping, options: CallOptions = {}): Promise<PortMapping> {
    this.requireUpnpMapping(mapping);
    const permanent = mapping.protocolData?.['leaseMode'] === 'permanent';
    try {
      return await this.access.withEndpoint(
        mapping.target,
        this.access.endpointOf(mapping),
        options.signal,
        async (endpoint) => {
          await this.access.callAction(
            mapping.target,
            endpoint,
            'AddPortMapping',
            this.addArguments(
              mapping.target,
              mapping.protocol,
              mapping.externalPort,
              mapping.internalPort,
              mapping.description ?? DEFAULT_DESCRIPTION,
              permanent ? 0 : clampLease(mapping.lifetimeSeconds),
            ),
            options.signal,
          );
          return this.buildMapping(mapping.target, endpoint, {
            protocol: mapping.protocol,
            internalPort: mapping.internalPort,
            externalPort: mapping.externalPort,
            lifetimeSeconds: mapping.lifetimeSeconds,
            leaseMode: permanent ? 'permanent' : 'timed',
            description: mapping.description,
            externalAddress: mapping.externalAddress,
          });
        },
      );
    } catch (error) {
      throw this.access.toPortMappingError(error);
    }
  }

  /** Deletes the mapping. A mapping that is already gone (error 714) counts as success. */
  async removeMapping(mapping: PortMapping, options: CallOptions = {}): Promise<void> {
    this.requireUpnpMapping(mapping);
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
              'DeletePortMapping',
              [
                ['NewRemoteHost', ''],
                ['NewExternalPort', String(mapping.externalPort)],
                ['NewProtocol', mapping.protocol],
              ],
              options.signal,
            );
          } catch (error) {
            if (!(error instanceof ActionFault && error.fault.errorCode === 714)) {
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
   * Lists the gateway's mappings for the target's interface address, by reading the table one
   * entry at a time until the gateway reports the end or 256 entries were read. A mapping that
   * never expires has `lifetimeSeconds` 0 and an `expiresAtMs` of `Number.MAX_SAFE_INTEGER`.
   * This is the tool for finding mappings left behind by a process that crashed.
   */
  async listMappings(
    target: GatewayTarget,
    options: CallOptions = {},
  ): Promise<readonly PortMapping[]> {
    this.requireIPv4(target);
    try {
      return await this.access.withEndpoint(target, undefined, options.signal, async (endpoint) => {
        const found: PortMapping[] = [];
        for (let index = 0; index < MAX_LIST_ENTRIES; index += 1) {
          let values: Readonly<Record<string, string | undefined>>;
          try {
            values = await this.access.callAction(
              target,
              endpoint,
              'GetGenericPortMappingEntry',
              [['NewPortMappingIndex', String(index)]],
              options.signal,
            );
          } catch (error) {
            if (
              error instanceof ActionFault &&
              (error.fault.errorCode === 713 || error.fault.errorCode === 714)
            ) {
              break;
            }
            throw error;
          }
          const mapping = this.entryToMapping(target, endpoint, values);
          if (mapping !== undefined) {
            found.push(mapping);
          }
        }
        return found;
      });
    } catch (error) {
      throw this.access.toPortMappingError(error);
    }
  }

  private isIPv4Target(target: GatewayTarget): boolean {
    return this.access.matchesFamily(target);
  }

  private requireIPv4(target: GatewayTarget): void {
    if (!this.isIPv4Target(target)) {
      throw failure(PortMappingErrorCode.UNSUPPORTED_PROTOCOL, 'UPnP support here is IPv4 only');
    }
  }

  private requireUpnpMapping(mapping: PortMapping): void {
    if (mapping.natProtocol !== 'upnp') {
      throw new PortMappingError(
        PortMappingErrorCode.INVALID_ARGUMENT,
        `mapping ${mapping.id} was not made with UPnP`,
      );
    }
    this.requireIPv4(mapping.target);
  }

  private addArguments(
    target: GatewayTarget,
    protocol: TransportProtocol,
    externalPort: number,
    internalPort: number,
    description: string,
    lease: number,
  ): readonly (readonly [string, string])[] {
    return [
      ['NewRemoteHost', ''],
      ['NewExternalPort', String(externalPort)],
      ['NewProtocol', protocol],
      ['NewInternalPort', String(internalPort)],
      ['NewInternalClient', target.interfaceAddress],
      ['NewEnabled', '1'],
      ['NewPortMappingDescription', description],
      ['NewLeaseDuration', String(lease)],
    ];
  }

  /**
   * Adds the mapping and works around routers that cannot do everything: 724 retries with
   * equal ports, 725 retries with a permanent lease, and a conflict (718) when no external
   * port was demanded retries with random ports. Each workaround runs at most once, except
   * the random ports, which get three tries.
   */
  private async addWithWorkarounds(
    target: GatewayTarget,
    endpoint: ServiceEndpoint,
    request: MappingRequest,
    requestedLease: number,
    signal: AbortSignal | undefined,
  ): Promise<AddOutcome> {
    const demanded = request.externalPort !== undefined;
    const useAny = !demanded && serviceVersion(endpoint.serviceType) >= 2;
    const description = request.description ?? DEFAULT_DESCRIPTION;
    let externalPort = request.externalPort ?? request.internalPort;
    let lease = requestedLease;
    let leaseMode: 'timed' | 'permanent' = 'timed';
    let triedSamePorts = false;
    let triedPermanent = false;
    let fallbackTries = 0;

    for (;;) {
      try {
        const args = this.addArguments(
          target,
          request.protocol,
          externalPort,
          request.internalPort,
          description,
          lease,
        );
        if (useAny) {
          const values = await this.access.callAction(
            target,
            endpoint,
            'AddAnyPortMapping',
            args,
            signal,
          );
          const reserved = Number(values['NewReservedPort']);
          if (!Number.isInteger(reserved) || reserved < 1 || reserved > 65535) {
            throw failure(
              PortMappingErrorCode.INVALID_RESPONSE,
              'the gateway did not report a usable reserved port',
            );
          }
          return { externalPort: reserved, leaseMode };
        }
        await this.access.callAction(target, endpoint, 'AddPortMapping', args, signal);
        return { externalPort, leaseMode };
      } catch (error) {
        if (!(error instanceof ActionFault)) {
          throw error;
        }
        const code = error.fault.errorCode;
        if (code === 724 && !triedSamePorts && externalPort !== request.internalPort) {
          triedSamePorts = true;
          externalPort = request.internalPort;
        } else if (code === 725 && !triedPermanent) {
          triedPermanent = true;
          lease = 0;
          leaseMode = 'permanent';
        } else if (code === 718 && !demanded && !useAny && fallbackTries < MAX_FALLBACK_TRIES) {
          fallbackTries += 1;
          externalPort =
            FALLBACK_PORT_START + Math.floor(randomFraction(this.random) * FALLBACK_PORT_COUNT);
        } else {
          throw error;
        }
      }
    }
  }

  /**
   * Asks the gateway for its external address (`GetExternalIPAddress`) without creating
   * anything. Rejects when the gateway does not answer or reports no usable address.
   */
  async getExternalAddress(target: GatewayTarget, options: CallOptions = {}): Promise<string> {
    this.requireIPv4(target);
    try {
      return await this.access.withEndpoint(target, undefined, options.signal, async (endpoint) => {
        const values = await this.access.callAction(
          target,
          endpoint,
          'GetExternalIPAddress',
          [],
          options.signal,
        );
        const address = values['NewExternalIPAddress'];
        if (address === undefined || !isIPv4(address) || address === '0.0.0.0') {
          throw failure(
            PortMappingErrorCode.INVALID_RESPONSE,
            'the gateway did not report a usable external address',
          );
        }
        return address;
      });
    } catch (error) {
      throw this.access.toPortMappingError(error);
    }
  }

  /** The address lookup after a mapping exists is best effort, so every failure is swallowed. */
  private async tryExternalAddress(
    target: GatewayTarget,
    endpoint: ServiceEndpoint,
    signal: AbortSignal | undefined,
  ): Promise<string | undefined> {
    try {
      const values = await this.access.callAction(
        target,
        endpoint,
        'GetExternalIPAddress',
        [],
        signal,
      );
      const address = values['NewExternalIPAddress'];
      return address !== undefined && isIPv4(address) && address !== '0.0.0.0'
        ? address
        : undefined;
    } catch {
      return undefined;
    }
  }

  private buildMapping(
    target: GatewayTarget,
    endpoint: ServiceEndpoint,
    fields: {
      protocol: TransportProtocol;
      internalPort: number;
      externalPort: number;
      lifetimeSeconds: number;
      leaseMode: 'timed' | 'permanent';
      description: string | undefined;
      externalAddress: string | undefined;
    },
  ): PortMapping {
    const createdAtMs = this.clock.nowMs();
    return {
      id: createMappingId({
        natProtocol: 'upnp',
        gatewayAddress: target.gatewayAddress,
        protocol: fields.protocol,
        externalPort: fields.externalPort,
      }),
      natProtocol: 'upnp',
      target: { interfaceAddress: target.interfaceAddress, gatewayAddress: target.gatewayAddress },
      protocol: fields.protocol,
      internalPort: fields.internalPort,
      externalPort: fields.externalPort,
      ...(fields.externalAddress === undefined ? {} : { externalAddress: fields.externalAddress }),
      lifetimeSeconds: fields.lifetimeSeconds,
      createdAtMs,
      expiresAtMs: createdAtMs + fields.lifetimeSeconds * 1000,
      ...(fields.description === undefined ? {} : { description: fields.description }),
      protocolData: {
        controlUrl: endpoint.controlUrl,
        serviceType: endpoint.serviceType,
        leaseMode: fields.leaseMode,
      },
    };
  }

  /** Converts a table entry, or returns `undefined` for entries this client does not manage. */
  private entryToMapping(
    target: GatewayTarget,
    endpoint: ServiceEndpoint,
    values: Readonly<Record<string, string | undefined>>,
  ): PortMapping | undefined {
    const protocol = values['NewProtocol']?.toUpperCase();
    const externalPort = Number(values['NewExternalPort']);
    const internalPort = Number(values['NewInternalPort']);
    const lease = Number(values['NewLeaseDuration']);
    const validPort = (port: number): boolean =>
      Number.isInteger(port) && port >= 1 && port <= 65535;
    if (
      (protocol !== 'TCP' && protocol !== 'UDP') ||
      !validPort(externalPort) ||
      !validPort(internalPort) ||
      !Number.isInteger(lease) ||
      lease < 0 ||
      (values['NewRemoteHost'] ?? '') !== '' ||
      values['NewInternalClient'] !== target.interfaceAddress
    ) {
      return undefined;
    }
    const permanent = lease === 0;
    const createdAtMs = this.clock.nowMs();
    const description = values['NewPortMappingDescription'];
    return {
      id: createMappingId({
        natProtocol: 'upnp',
        gatewayAddress: target.gatewayAddress,
        protocol,
        externalPort,
      }),
      natProtocol: 'upnp',
      target: { interfaceAddress: target.interfaceAddress, gatewayAddress: target.gatewayAddress },
      protocol,
      internalPort,
      externalPort,
      lifetimeSeconds: lease,
      createdAtMs,
      expiresAtMs: permanent ? NEVER_EXPIRES_MS : createdAtMs + lease * 1000,
      ...(description === undefined || description === '' ? {} : { description }),
      protocolData: {
        controlUrl: endpoint.controlUrl,
        serviceType: endpoint.serviceType,
        leaseMode: permanent ? 'permanent' : 'timed',
      },
    };
  }
}
