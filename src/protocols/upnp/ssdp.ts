import { isIPv6 } from 'node:net';

export const SSDP_PORT = 1900;
export const SSDP_MULTICAST_V4 = '239.255.255.250';
export const IGD_SEARCH_TARGET = 'urn:schemas-upnp-org:device:InternetGatewayDevice:1';
/** Responses name any version of the device type. */
export const IGD_DEVICE_PREFIX = 'urn:schemas-upnp-org:device:InternetGatewayDevice:';

const MAX_RESPONSE_BYTES = 4096;

function hostHeader(address: string, port: number): string {
  return `${isIPv6(address) ? `[${address}]` : address}:${String(port)}`;
}

export interface SearchOptions {
  /** The destination, which is the `HOST` header. */
  readonly address: string;
  readonly port: number;
  /** Seconds a device may wait before answering. Omit for a unicast search, which has none. */
  readonly mx?: number;
  readonly userAgent: string;
}

/** An `M-SEARCH` request for an Internet Gateway Device (UDA 1.1 section 1.3.2). */
export function buildSearch(options: SearchOptions): Uint8Array {
  const lines = [
    'M-SEARCH * HTTP/1.1',
    `HOST: ${hostHeader(options.address, options.port)}`,
    'MAN: "ssdp:discover"',
    ...(options.mx === undefined ? [] : [`MX: ${String(options.mx)}`]),
    `ST: ${IGD_SEARCH_TARGET}`,
    `USER-AGENT: ${options.userAgent}`,
    '',
    '',
  ];
  return new TextEncoder().encode(lines.join('\r\n'));
}

export interface SearchResponse {
  readonly location: string;
  readonly searchTarget: string;
  readonly usn?: string;
}

/**
 * Parses a search response, or returns `undefined` if it is not a `200 OK` with both a
 * `LOCATION` and an `ST` header that names an Internet Gateway Device of any version.
 */
export function parseSearchResponse(data: Uint8Array): SearchResponse | undefined {
  if (data.length === 0 || data.length > MAX_RESPONSE_BYTES) {
    return undefined;
  }
  const lines = new TextDecoder().decode(data).split(/\r?\n/);
  if (!/^HTTP\/1\.[01] 200(?: |$)/.test(lines[0] ?? '')) {
    return undefined;
  }
  const headers = new Map<string, string>();
  for (const line of lines.slice(1)) {
    if (line === '') {
      break;
    }
    const colon = line.indexOf(':');
    if (colon > 0) {
      const name = line.slice(0, colon).trim().toLowerCase();
      if (!headers.has(name)) {
        headers.set(name, line.slice(colon + 1).trim());
      }
    }
  }
  const location = headers.get('location');
  const searchTarget = headers.get('st');
  if (location === undefined || location === '' || !searchTarget?.startsWith(IGD_DEVICE_PREFIX)) {
    return undefined;
  }
  const usn = headers.get('usn');
  return { location, searchTarget, ...(usn === undefined ? {} : { usn }) };
}
