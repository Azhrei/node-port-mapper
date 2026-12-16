import { isIPv4, isIPv6 } from 'node:net';
import { PortMappingError, PortMappingErrorCode } from '../../errors/port-mapping-error.js';
import type { NetworkTransport, UdpSocket } from '../../network/transport.js';
import { udpExchange, type RetryPolicy } from '../../network/udp-exchange.js';
import type { Scheduler } from '../../time/scheduler.js';
import type { GatewayTarget } from '../../types/gateway.js';
import type { PortMapping } from '../../types/mapping.js';
import { identityFromDescription } from '../../diagnostics/identity.js';
import type { DiagnosticNotes } from '../../diagnostics/trace-entry.js';
import { toPcpBytes } from '../pcp/ip-address.js';
import { selectService, type ServiceEndpoint } from './device-description.js';
import { upnpError } from './error-codes.js';
import { buildSoapRequest, parseSoapResponse, soapActionHeader, type SoapFault } from './soap.js';
import { SSDP_MULTICAST_V4, SSDP_PORT, buildSearch, parseSearchResponse } from './ssdp.js';

/** The multicast hop limit UDA 1.1 asks for. */
const MULTICAST_TTL = 2;
export const USER_AGENT = 'node/22 UPnP/1.1 node-port-mapper/1.0';
export const DEFAULT_PROBE_RETRY: RetryPolicy = { initialDelayMs: 1000, maxAttempts: 3 };
export const DEFAULT_HTTP_TIMEOUT_MS = 5000;

export interface UpnpGatewayAccessOptions {
  readonly transport: NetworkTransport;
  readonly scheduler: Scheduler;
  /** Port the gateway listens on for SSDP searches. Defaults to 1900. */
  readonly ssdpPort?: number;
  /** Schedule for discovery. Defaults to 1 second initial wait and 3 attempts. */
  readonly probeRetry?: RetryPolicy;
  /** Limit for each HTTP request, in milliseconds. Defaults to 5000. */
  readonly httpTimeoutMs?: number;
  /** The service types to look for, best first. */
  readonly serviceTypes: readonly string[];
  /** Address family of the targets this access serves. IPv6 searches by unicast only. */
  readonly family: 4 | 6;
  /** Where to explain refusals and report who answered. See `design/diagnostics.md`. */
  readonly diagnostics?: DiagnosticNotes;
}

/** A SOAP fault, kept raw so the workarounds can look at the error code. */
export class ActionFault extends Error {
  constructor(
    readonly action: string,
    readonly fault: SoapFault,
  ) {
    super(`${action} faulted with ${String(fault.errorCode)}`);
  }
}

/** An HTTP failure that was not a UPnP fault. */
export class HttpFailure extends Error {
  constructor(readonly status: number) {
    super(`HTTP status ${String(status)}`);
  }
}

export function failure(
  code: PortMappingErrorCode,
  message: string,
  cause?: unknown,
): PortMappingError {
  return new PortMappingError(code, message, {
    natProtocol: 'upnp',
    ...(cause === undefined ? {} : { cause }),
  });
}

/** True for a failure that may mean the cached control URL is out of date. */
function mayBeStale(error: unknown): boolean {
  return (
    (error instanceof HttpFailure && (error.status === 404 || error.status === 410)) ||
    (error instanceof PortMappingError && error.code === PortMappingErrorCode.NETWORK_ERROR)
  );
}

/** A header value by name, whatever its case. */
function headerValue(headers: Readonly<Record<string, string>>, name: string): string | undefined {
  const wanted = name.toLowerCase();
  return Object.entries(headers).find(([key]) => key.toLowerCase() === wanted)?.[1];
}

/** Splits `fe80::1%eth0` into the address and its zone. */
export function splitZone(address: string): { readonly host: string; readonly zoneId?: string } {
  const index = address.indexOf('%');
  return index < 0
    ? { host: address }
    : { host: address.slice(0, index), zoneId: address.slice(index + 1) };
}

/** Lower case, no zone, no brackets, so equal addresses written differently compare equal. */
function normalizeHost(address: string): string {
  const bare = splitZone(address.replace(/^\[|\]$/g, '')).host.toLowerCase();
  if (isIPv6(bare)) {
    try {
      return new URL(`http://[${bare}]/`).hostname.replace(/^\[|\]$/g, '');
    } catch {
      return bare;
    }
  }
  return bare;
}

/** True for 2000::/3. */
function isGlobalIPv6(host: string): boolean {
  const firstGroup = host.split(':', 1)[0] ?? '';
  const first = firstGroup === '' ? 0 : Number.parseInt(firstGroup, 16);
  return first >= 0x2000 && first <= 0x3fff;
}

/** True when both are IPv6 and share their first 64 bits. */
function sameIPv6Prefix64(a: string, b: string): boolean {
  try {
    const left = toPcpBytes(a).slice(0, 8);
    const right = toPcpBytes(b).slice(0, 8);
    return left.every((byte, index) => byte === right[index]);
  } catch {
    return false;
  }
}

/**
 * Whether a URL from the gateway may be followed: plain http, and a host that is the gateway.
 * For IPv6 a global address on the same /64 as the interface also counts, because routers
 * often advertise their global address while the locator found their link local one.
 */
export function isSafeUrl(url: string, target: GatewayTarget): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:') {
      return false;
    }
    const host = normalizeHost(parsed.hostname);
    if (host === normalizeHost(target.gatewayAddress)) {
      return true;
    }
    const interfaceHost = normalizeHost(target.interfaceAddress);
    return (
      isIPv6(host) &&
      isIPv6(interfaceHost) &&
      isGlobalIPv6(host) &&
      sameIPv6Prefix64(host, interfaceHost)
    );
  } catch {
    return false;
  }
}

/**
 * Everything UPnP clients share that is not about one service: searching, fetching and caching
 * the control endpoint, SOAP calls, URL safety, and error translation.
 *
 * The endpoint of each gateway is cached in memory, so an action after a successful probe does
 * not search again.
 */
export class UpnpGatewayAccess {
  private readonly transport: NetworkTransport;
  private readonly scheduler: Scheduler;
  private readonly ssdpPort: number;
  private readonly probeRetry: RetryPolicy;
  private readonly httpTimeoutMs: number;
  private readonly serviceTypes: readonly string[];
  private readonly family: 4 | 6;
  private readonly diagnostics: DiagnosticNotes | undefined;
  private readonly endpoints = new Map<string, ServiceEndpoint>();

  constructor(options: UpnpGatewayAccessOptions) {
    this.transport = options.transport;
    this.scheduler = options.scheduler;
    this.ssdpPort = options.ssdpPort ?? SSDP_PORT;
    this.probeRetry = options.probeRetry ?? DEFAULT_PROBE_RETRY;
    this.httpTimeoutMs = options.httpTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
    this.serviceTypes = options.serviceTypes;
    this.family = options.family;
    this.diagnostics = options.diagnostics;
    if (!Number.isInteger(this.ssdpPort) || this.ssdpPort < 1 || this.ssdpPort > 65535) {
      throw new PortMappingError(
        PortMappingErrorCode.INVALID_ARGUMENT,
        `ssdpPort must be an integer from 1 to 65535, got ${String(this.ssdpPort)}`,
      );
    }
  }

  /** True when both addresses are of the family this access serves. */
  matchesFamily(target: GatewayTarget): boolean {
    const test = this.family === 4 ? isIPv4 : isIPv6;
    return (
      test(splitZone(target.interfaceAddress).host) && test(splitZone(target.gatewayAddress).host)
    );
  }

  /** The endpoint stored on a mapping, if it passes the safety rules. */
  endpointOf(mapping: PortMapping): ServiceEndpoint | undefined {
    const serviceType = mapping.protocolData?.['serviceType'];
    const controlUrl = mapping.protocolData?.['controlUrl'];
    return serviceType !== undefined &&
      controlUrl !== undefined &&
      isSafeUrl(controlUrl, mapping.target)
      ? { serviceType, controlUrl }
      : undefined;
  }

  toPortMappingError(error: unknown): unknown {
    if (error instanceof ActionFault) {
      return upnpError(error.fault.errorCode, error.fault.errorDescription, error.action);
    }
    if (error instanceof HttpFailure) {
      return failure(
        PortMappingErrorCode.ROUTER_ERROR,
        `the gateway answered the UPnP request with HTTP status ${String(error.status)}`,
      );
    }
    return error;
  }

  /**
   * Runs `operation` with the cached endpoint, or with `hint` (the endpoint stored on a
   * mapping), or after discovery. If a cached or hinted endpoint fails in a way that may mean
   * the router changed its control URL, it is dropped and the operation runs once more after
   * a fresh discovery.
   */
  async withEndpoint<T>(
    target: GatewayTarget,
    hint: ServiceEndpoint | undefined,
    signal: AbortSignal | undefined,
    operation: (endpoint: ServiceEndpoint) => Promise<T>,
  ): Promise<T> {
    const key = target.gatewayAddress;
    const known = this.endpoints.get(key) ?? hint;
    if (known === undefined) {
      return operation(await this.requireEndpoint(target, signal));
    }
    try {
      const result = await operation(known);
      this.endpoints.set(key, known);
      return result;
    } catch (error) {
      if (!mayBeStale(error)) {
        throw error;
      }
      this.endpoints.delete(key);
      this.diagnostics?.note('upnp', 'the cached control endpoint failed, searching again', {
        gateway: key,
        error: error instanceof Error ? error.message : String(error),
      });
      return operation(await this.requireEndpoint(target, signal));
    }
  }

  async requireEndpoint(
    target: GatewayTarget,
    signal: AbortSignal | undefined,
  ): Promise<ServiceEndpoint> {
    const endpoint = await this.discover(target, signal, false);
    if (endpoint === undefined) {
      throw failure(
        PortMappingErrorCode.UNSUPPORTED_PROTOCOL,
        `no UPnP gateway with the needed service answered at ${target.gatewayAddress}`,
      );
    }
    return endpoint;
  }

  /**
   * Searches, fetches the description, and caches the best matching service. Returns
   * `undefined` when nothing answers or the description has no such service. With `lenient`,
   * a failure to fetch the description also gives `undefined`.
   */
  async discover(
    target: GatewayTarget,
    signal: AbortSignal | undefined,
    lenient: boolean,
  ): Promise<ServiceEndpoint | undefined> {
    const location = await this.search(target, signal);
    if (location === undefined) {
      return undefined;
    }
    if (!isSafeUrl(location, target)) {
      this.diagnostics?.note('upnp', 'refused a description URL that is not on the gateway', {
        url: location,
        gateway: target.gatewayAddress,
      });
      throw failure(
        PortMappingErrorCode.INVALID_RESPONSE,
        `the gateway pointed to a description at ${location}, which is not on the gateway`,
      );
    }

    let endpoint: ServiceEndpoint | undefined;
    try {
      const response = await this.transport.httpRequest({
        method: 'GET',
        url: location,
        headers: { 'User-Agent': USER_AGENT },
        ...this.routing(target),
        timeoutMs: this.httpTimeoutMs,
        ...(signal === undefined ? {} : { signal }),
      });
      if (response.status !== 200) {
        this.diagnostics?.note('upnp', 'the device description did not answer 200', {
          url: location,
          status: response.status,
        });
        throw failure(
          PortMappingErrorCode.INVALID_RESPONSE,
          `the device description answered with HTTP status ${String(response.status)}`,
        );
      }
      this.diagnostics?.identity(
        target.gatewayAddress,
        identityFromDescription(response.body, headerValue(response.headers, 'server')),
      );
      endpoint = selectService(response.body, location, this.serviceTypes);
      if (endpoint === undefined) {
        this.diagnostics?.note('upnp', 'the description has none of the wanted services', {
          wanted: [...this.serviceTypes],
        });
      }
    } catch (error) {
      if (
        lenient &&
        error instanceof PortMappingError &&
        error.code !== PortMappingErrorCode.ABORTED
      ) {
        return undefined;
      }
      throw error;
    }

    if (endpoint === undefined) {
      return undefined;
    }
    if (!isSafeUrl(endpoint.controlUrl, target)) {
      this.diagnostics?.note('upnp', 'refused a control URL that is not on the gateway', {
        url: endpoint.controlUrl,
        gateway: target.gatewayAddress,
      });
      throw failure(
        PortMappingErrorCode.INVALID_RESPONSE,
        `the control URL ${endpoint.controlUrl} is not on the gateway`,
      );
    }
    this.endpoints.set(target.gatewayAddress, endpoint);
    return endpoint;
  }

  /** One SOAP action. Throws `ActionFault` or `HttpFailure` for gateway failures. */
  async callAction(
    target: GatewayTarget,
    endpoint: ServiceEndpoint,
    action: string,
    args: readonly (readonly [string, string])[],
    signal: AbortSignal | undefined,
  ): Promise<Readonly<Record<string, string | undefined>>> {
    const response = await this.transport.httpRequest({
      method: 'POST',
      url: endpoint.controlUrl,
      headers: {
        'Content-Type': 'text/xml; charset="utf-8"',
        SOAPACTION: soapActionHeader(endpoint.serviceType, action),
        'User-Agent': USER_AGENT,
      },
      body: buildSoapRequest(endpoint.serviceType, action, args),
      ...this.routing(target),
      timeoutMs: this.httpTimeoutMs,
      ...(signal === undefined ? {} : { signal }),
    });

    let result;
    try {
      result = parseSoapResponse(response.body, action);
    } catch (error) {
      if (response.status !== 200) {
        throw new HttpFailure(response.status);
      }
      throw error;
    }
    if (result.kind === 'fault') {
      throw new ActionFault(action, result);
    }
    if (response.status !== 200) {
      throw new HttpFailure(response.status);
    }
    return result.values;
  }

  /** The source address and, for a link local gateway, the zone every HTTP request needs. */
  private routing(target: GatewayTarget): { localAddress: string; zoneId?: string } {
    const zoneId = splitZone(target.gatewayAddress).zoneId;
    return {
      localAddress: target.interfaceAddress,
      ...(zoneId === undefined ? {} : { zoneId }),
    };
  }

  /** Sends the search by unicast, and for IPv4 also by multicast, and returns the `LOCATION`. */
  private async search(
    target: GatewayTarget,
    signal: AbortSignal | undefined,
  ): Promise<string | undefined> {
    const { socket, multicast } = await this.openSearchSocket(target);
    try {
      const gatewayHost = splitZone(target.gatewayAddress).host;
      const unicastRequest = buildSearch({
        address: gatewayHost,
        port: this.ssdpPort,
        userAgent: USER_AGENT,
      });
      const multicastRequest = buildSearch({
        address: SSDP_MULTICAST_V4,
        port: this.ssdpPort,
        mx: 1,
        userAgent: USER_AGENT,
      });
      const both: UdpSocket = {
        send: async (data, port, address) => {
          const [unicast] = await Promise.allSettled([
            socket.send(data, port, address),
            multicast
              ? socket.send(multicastRequest, this.ssdpPort, SSDP_MULTICAST_V4)
              : Promise.resolve(),
          ]);
          if (unicast.status === 'rejected') {
            throw unicast.reason instanceof Error
              ? unicast.reason
              : new Error(String(unicast.reason));
          }
        },
        onMessage: (listener) => socket.onMessage(listener),
        close: () => {
          socket.close();
        },
      };
      const wanted = normalizeHost(target.gatewayAddress);
      return await udpExchange<string>({
        socket: both,
        request: unicastRequest,
        port: this.ssdpPort,
        // The zone stays on the destination, where a link local address needs it.
        address: target.gatewayAddress,
        retry: this.probeRetry,
        scheduler: this.scheduler,
        ...(signal === undefined ? {} : { signal }),
        accept: (message) => {
          if (normalizeHost(message.address) !== wanted) {
            this.diagnostics?.note('upnp', 'ignored a search reply from another address', {
              from: message.address,
              expected: target.gatewayAddress,
            });
            return undefined;
          }
          const location = parseSearchResponse(message.data)?.location;
          if (location === undefined) {
            this.diagnostics?.note('upnp', 'ignored a search reply that is not a gateway answer', {
              from: message.address,
              bytes: message.data.length,
            });
          }
          return location;
        },
      });
    } catch (error) {
      if (
        error instanceof PortMappingError &&
        error.code === PortMappingErrorCode.NETWORK_TIMEOUT
      ) {
        return undefined;
      }
      throw error;
    } finally {
      socket.close();
    }
  }

  /** Opens a socket that can send multicast (IPv4 only), or a plain one when the interface cannot. */
  private async openSearchSocket(
    target: GatewayTarget,
  ): Promise<{ socket: UdpSocket; multicast: boolean }> {
    if (this.family === 4) {
      try {
        const socket = await this.transport.openUdpSocket({
          localAddress: target.interfaceAddress,
          multicastTtl: MULTICAST_TTL,
        });
        return { socket, multicast: true };
      } catch (error) {
        if (
          error instanceof PortMappingError &&
          error.code !== PortMappingErrorCode.NETWORK_ERROR
        ) {
          throw error;
        }
      }
    }
    try {
      const socket = await this.transport.openUdpSocket({ localAddress: target.interfaceAddress });
      return { socket, multicast: false };
    } catch (error) {
      throw error instanceof PortMappingError
        ? error
        : failure(
            PortMappingErrorCode.NETWORK_ERROR,
            `could not open a UDP socket on ${target.interfaceAddress}`,
            error,
          );
    }
  }
}
