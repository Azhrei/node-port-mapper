import { describe, expect, it } from 'vitest';
import {
  isGlobalUnicastIPv6,
  nodeInterfaceTable,
  pickInterfaceAddress,
  type InterfaceAddress,
} from '../src/gateway/interface-table.js';

const v4 = (address: string, netmask: string, internal = false): InterfaceAddress => ({
  address,
  netmask,
  family: 'IPv4',
  internal,
});
const v6 = (address: string, internal = false): InterfaceAddress => ({
  address,
  family: 'IPv6',
  internal,
});

describe('pickInterfaceAddress', () => {
  it('prefers the IPv4 address whose subnet holds the gateway', () => {
    const list = [v4('10.0.0.5', '255.255.255.0'), v4('192.168.1.50', '255.255.255.0')];
    expect(pickInterfaceAddress(list, 4, '192.168.1.1')).toBe('192.168.1.50');
  });

  it('falls back to the first non loopback IPv4 address', () => {
    const list = [v4('127.0.0.1', '255.0.0.0', true), v4('10.0.0.5', '255.255.255.0')];
    expect(pickInterfaceAddress(list, 4, '172.16.0.1')).toBe('10.0.0.5');
  });

  it('handles high addresses and odd netmasks without sign errors', () => {
    const list = [v4('10.0.0.5', '255.255.255.0'), v4('200.1.2.130', '255.255.255.128')];
    expect(pickInterfaceAddress(list, 4, '200.1.2.129')).toBe('200.1.2.130');
  });

  it('tolerates a missing or bad netmask', () => {
    const list: InterfaceAddress[] = [
      { address: '10.0.0.5', family: 'IPv4', internal: false },
      { address: '10.0.0.6', family: 'IPv4', internal: false, netmask: 'bad' },
    ];
    expect(pickInterfaceAddress(list, 4, 'also bad')).toBe('10.0.0.5');
    expect(pickInterfaceAddress(list, 4, '10.0.0.1')).toBe('10.0.0.5');
  });

  it('takes only global unicast IPv6 addresses', () => {
    const list = [v6('fe80::1'), v6('fd00::5'), v6('::1', true), v6('2001:db8::5')];
    expect(pickInterfaceAddress(list, 6, 'fe80::2')).toBe('2001:db8::5');
    expect(pickInterfaceAddress(list.slice(0, 3), 6, 'fe80::2')).toBeUndefined();
  });

  it('returns undefined when the family has no address', () => {
    expect(pickInterfaceAddress([v6('2001:db8::5')], 4, '10.0.0.1')).toBeUndefined();
    expect(pickInterfaceAddress([], 6, 'fe80::1')).toBeUndefined();
  });
});

describe('isGlobalUnicastIPv6', () => {
  it('accepts 2000::/3 only', () => {
    expect(isGlobalUnicastIPv6('2001:db8::1')).toBe(true);
    expect(isGlobalUnicastIPv6('3fff::1')).toBe(true);
    expect(isGlobalUnicastIPv6('4000::1')).toBe(false);
    expect(isGlobalUnicastIPv6('fe80::1')).toBe(false);
    expect(isGlobalUnicastIPv6('::1')).toBe(false);
    expect(isGlobalUnicastIPv6('::')).toBe(false);
  });
});

describe('nodeInterfaceTable', () => {
  it('returns an object of interfaces', () => {
    expect(typeof nodeInterfaceTable()).toBe('object');
  });
});
