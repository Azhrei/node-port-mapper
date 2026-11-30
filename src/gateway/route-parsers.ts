import { isIPv4, isIPv6 } from 'node:net';

/** A default route reduced to the fields any platform can give. */
export interface RouteCandidate {
  /** For link local IPv6 gateways the zone (`%name`) is included once the interface is known. */
  readonly gatewayAddress: string;
  readonly metric: number;
  readonly interfaceName?: string;
  readonly interfaceIndex?: number;
  /** Set when the platform lists the local address in the route itself (Windows IPv4). */
  readonly interfaceAddress?: string;
}

const RTF_UP = 0x1;
const RTF_GATEWAY = 0x2;

export type Endianness = 'LE' | 'BE';

function parseHex(text: string): number | undefined {
  return /^[0-9a-fA-F]+$/.test(text) ? Number.parseInt(text, 16) : undefined;
}

function hexToIPv4(hex: string, endianness: Endianness): string | undefined {
  if (!/^[0-9a-fA-F]{8}$/.test(hex)) {
    return undefined;
  }
  const bytes = [0, 2, 4, 6].map((offset) => Number.parseInt(hex.slice(offset, offset + 2), 16));
  return (endianness === 'LE' ? bytes.reverse() : bytes).join('.');
}

/** Formats 32 hex digits as an IPv6 address, compressing the longest run of zero groups. */
export function hexToIPv6(hex: string): string | undefined {
  if (!/^[0-9a-fA-F]{32}$/.test(hex)) {
    return undefined;
  }
  const groups: string[] = [];
  for (let index = 0; index < 32; index += 4) {
    groups.push(Number.parseInt(hex.slice(index, index + 4), 16).toString(16));
  }
  let bestStart = -1;
  let bestLength = 0;
  for (let start = 0; start < 8; start += 1) {
    let length = 0;
    while (start + length < 8 && groups[start + length] === '0') {
      length += 1;
    }
    if (length > bestLength) {
      bestStart = start;
      bestLength = length;
    }
  }
  if (bestLength < 2) {
    return groups.join(':');
  }
  const head = groups.slice(0, bestStart).join(':');
  const tail = groups.slice(bestStart + bestLength).join(':');
  return `${head}::${tail}`;
}

function byMetric(candidates: RouteCandidate[]): RouteCandidate[] {
  // Array.prototype.sort is stable, so equal metrics keep their listing order.
  return candidates.sort((a, b) => a.metric - b.metric);
}

/** Default IPv4 routes from `/proc/net/route`, lowest metric first. */
export function parseLinuxRoutes(text: string, endianness: Endianness = 'LE'): RouteCandidate[] {
  const found: RouteCandidate[] = [];
  for (const line of text.split('\n')) {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 8) {
      continue;
    }
    const [name, destination, gateway, flagsText, , , metricText, mask] = fields;
    const flags = parseHex(flagsText ?? '');
    const metric = Number(metricText);
    if (
      name === undefined ||
      flags === undefined ||
      destination !== '00000000' ||
      mask !== '00000000' ||
      (flags & (RTF_UP | RTF_GATEWAY)) !== (RTF_UP | RTF_GATEWAY) ||
      !Number.isInteger(metric)
    ) {
      continue;
    }
    const address = hexToIPv4(gateway ?? '', endianness);
    if (address !== undefined && address !== '0.0.0.0') {
      found.push({ gatewayAddress: address, metric, interfaceName: name });
    }
  }
  return byMetric(found);
}

/** Default IPv6 routes from `/proc/net/ipv6_route`, lowest metric first. */
export function parseLinuxIPv6Routes(text: string): RouteCandidate[] {
  const found: RouteCandidate[] = [];
  for (const line of text.split('\n')) {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 10) {
      continue;
    }
    const [destination, prefix, , , nextHop, metricText, , , flagsText, name] = fields;
    const flags = parseHex(flagsText ?? '');
    const metric = parseHex(metricText ?? '');
    if (
      name === undefined ||
      flags === undefined ||
      metric === undefined ||
      destination !== '0'.repeat(32) ||
      prefix !== '00' ||
      (flags & (RTF_UP | RTF_GATEWAY)) !== (RTF_UP | RTF_GATEWAY)
    ) {
      continue;
    }
    const address = hexToIPv6(nextHop ?? '');
    if (address !== undefined && address !== '::') {
      found.push({ gatewayAddress: address, metric, interfaceName: name });
    }
  }
  return byMetric(found);
}

/** Default routes from `netstat -rn -f inet` or `inet6` on macOS, in listing order. */
export function parseMacosRoutes(text: string, family: 4 | 6): RouteCandidate[] {
  const found: RouteCandidate[] = [];
  for (const line of text.split('\n')) {
    const [destination, gateway, flags, name] = line.trim().split(/\s+/);
    if (
      destination !== 'default' ||
      gateway === undefined ||
      flags === undefined ||
      name === undefined ||
      !flags.includes('U') ||
      !flags.includes('G') ||
      flags.includes('I')
    ) {
      continue;
    }
    const bare = gateway.split('%', 1)[0] ?? '';
    if (family === 4 ? !isIPv4(gateway) : !isIPv6(bare)) {
      continue;
    }
    found.push({
      gatewayAddress: family === 6 && !gateway.includes('%') ? `${gateway}%${name}` : gateway,
      metric: 0,
      interfaceName: name,
    });
  }
  return found;
}

/** Default routes from `route print -4` or `-6` on Windows, lowest metric first. */
export function parseWindowsRoutes(text: string, family: 4 | 6): RouteCandidate[] {
  const found: RouteCandidate[] = [];
  for (const line of text.split('\n')) {
    const fields = line.trim().split(/\s+/);
    if (family === 4) {
      const [destination, mask, gateway, local, metricText] = fields;
      if (
        fields.length === 5 &&
        destination === '0.0.0.0' &&
        mask === '0.0.0.0' &&
        gateway !== undefined &&
        local !== undefined &&
        isIPv4(gateway) &&
        isIPv4(local) &&
        /^\d+$/.test(metricText ?? '')
      ) {
        found.push({
          gatewayAddress: gateway,
          metric: Number(metricText),
          interfaceAddress: local,
        });
      }
    } else {
      const [indexText, metricText, destination, gateway] = fields;
      if (
        fields.length === 4 &&
        destination === '::/0' &&
        gateway !== undefined &&
        isIPv6(gateway.split('%', 1)[0] ?? '') &&
        /^\d+$/.test(indexText ?? '') &&
        /^\d+$/.test(metricText ?? '')
      ) {
        found.push({
          gatewayAddress: gateway,
          metric: Number(metricText),
          interfaceIndex: Number(indexText),
        });
      }
    }
  }
  return byMetric(found);
}
