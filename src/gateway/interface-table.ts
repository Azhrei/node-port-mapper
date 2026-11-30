import { networkInterfaces } from 'node:os';

/** One address of one interface, in the shape of `os.networkInterfaces()`. */
export interface InterfaceAddress {
  readonly address: string;
  readonly family: 'IPv4' | 'IPv6';
  readonly internal: boolean;
  readonly netmask?: string;
  /** Interface index, set by Node for link local IPv6 addresses. */
  readonly scopeid?: number;
}

export type InterfaceMap = Readonly<Record<string, readonly InterfaceAddress[] | undefined>>;

/** Reads the host's interfaces. Injected so tests supply their own. */
export type InterfaceTable = () => InterfaceMap;

export const nodeInterfaceTable: InterfaceTable = () => networkInterfaces();

function ipv4ToNumber(address: string): number | undefined {
  const parts = address.split('.');
  if (parts.length !== 4) {
    return undefined;
  }
  let value = 0;
  for (const part of parts) {
    const octet = Number(part);
    if (!/^\d{1,3}$/.test(part) || octet > 255) {
      return undefined;
    }
    value = value * 256 + octet;
  }
  return value;
}

function sameSubnet(a: string, b: string, netmask: string | undefined): boolean {
  const left = ipv4ToNumber(a);
  const right = ipv4ToNumber(b);
  const mask = netmask === undefined ? undefined : ipv4ToNumber(netmask);
  if (left === undefined || right === undefined || mask === undefined) {
    return false;
  }
  // Work in bit strings to stay clear of signed 32 bit arithmetic.
  const bits = (value: number): string => value.toString(2).padStart(32, '0');
  const m = bits(mask);
  const l = bits(left);
  const r = bits(right);
  for (let index = 0; index < 32; index += 1) {
    if (m[index] === '1' && l[index] !== r[index]) {
      return false;
    }
  }
  return true;
}

/** True for 2000::/3, the global unicast range. */
export function isGlobalUnicastIPv6(address: string): boolean {
  const first = address.split(':', 1)[0] ?? '';
  const value = Number.parseInt(first === '' ? '0' : first, 16);
  return Number.isInteger(value) && value >= 0x2000 && value <= 0x3fff;
}

/**
 * The address to use on an interface. For IPv4 the first non loopback address, preferring one
 * whose subnet holds the gateway. For IPv6 the first global unicast address.
 */
export function pickInterfaceAddress(
  addresses: readonly InterfaceAddress[],
  family: 4 | 6,
  gatewayAddress: string,
): string | undefined {
  if (family === 4) {
    const usable = addresses.filter((entry) => entry.family === 'IPv4' && !entry.internal);
    const onSubnet = usable.find((entry) =>
      sameSubnet(entry.address, gatewayAddress, entry.netmask),
    );
    return (onSubnet ?? usable[0])?.address;
  }
  return addresses.find(
    (entry) => entry.family === 'IPv6' && !entry.internal && isGlobalUnicastIPv6(entry.address),
  )?.address;
}
