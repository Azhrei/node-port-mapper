import { describe, expect, it } from 'vitest';
import {
  hexToIPv6,
  parseLinuxIPv6Routes,
  parseLinuxRoutes,
  parseMacosRoutes,
  parseWindowsRoutes,
} from '../src/gateway/route-parsers.js';

const LINUX_V4 = `Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT
eth0\t00000000\t0100A8C0\t0003\t0\t0\t100\t00000000\t0\t0\t0
wlan0\t00000000\t0101A8C0\t0003\t0\t0\t600\t00000000\t0\t0\t0
eth0\t0000A8C0\t00000000\t0001\t0\t0\t100\t00FFFFFF\t0\t0\t0
docker0\t000011AC\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0
`;

describe('parseLinuxRoutes', () => {
  it('reads default routes, lowest metric first', () => {
    expect(parseLinuxRoutes(LINUX_V4)).toEqual([
      { gatewayAddress: '192.168.0.1', metric: 100, interfaceName: 'eth0' },
      { gatewayAddress: '192.168.1.1', metric: 600, interfaceName: 'wlan0' },
    ]);
  });

  it('orders by metric whatever the listing order', () => {
    const text = LINUX_V4.split('\n');
    const swapped = [text[0], text[2], text[1], ...text.slice(3)].join('\n');
    expect(parseLinuxRoutes(swapped)[0]?.interfaceName).toBe('eth0');
  });

  it('reads big endian addresses', () => {
    const text = 'eth0\t00000000\tC0A80001\t0003\t0\t0\t0\t00000000\t0\t0\t0';
    expect(parseLinuxRoutes(text, 'BE')[0]?.gatewayAddress).toBe('192.168.0.1');
  });

  it('skips routes that are down or have no gateway flag', () => {
    const text = [
      'eth0\t00000000\t0100A8C0\t0002\t0\t0\t0\t00000000\t0\t0\t0',
      'eth0\t00000000\t0100A8C0\t0001\t0\t0\t0\t00000000\t0\t0\t0',
      'eth0\t00000000\t00000000\t0003\t0\t0\t0\t00000000\t0\t0\t0',
    ].join('\n');
    expect(parseLinuxRoutes(text)).toEqual([]);
  });

  it('ignores empty or malformed text', () => {
    expect(parseLinuxRoutes('')).toEqual([]);
    expect(parseLinuxRoutes('garbage\nmore garbage here')).toEqual([]);
    expect(parseLinuxRoutes('eth0\t00000000\tZZZZZZZZ\t0003\t0\t0\t1\t00000000')).toEqual([]);
  });
});

describe('hexToIPv6', () => {
  it('compresses the longest zero run', () => {
    expect(hexToIPv6('fe800000000000000000000000000001')).toBe('fe80::1');
    expect(hexToIPv6('20010db8000000000000000000000001')).toBe('2001:db8::1');
    expect(hexToIPv6('00000000000000000000000000000000')).toBe('::');
    expect(hexToIPv6('20010db80001000100010001ac100001')).toBe('2001:db8:1:1:1:1:ac10:1');
  });

  it('does not compress a single zero group', () => {
    expect(hexToIPv6('20010db8000100020003000400050006')).toBe('2001:db8:1:2:3:4:5:6');
    expect(hexToIPv6('20010db8000000010002000300040005')).toBe('2001:db8:0:1:2:3:4:5');
  });

  it('rejects bad input', () => {
    expect(hexToIPv6('fe80')).toBeUndefined();
    expect(hexToIPv6('zz800000000000000000000000000001')).toBeUndefined();
  });
});

describe('parseLinuxIPv6Routes', () => {
  const zeros = '0'.repeat(32);
  const line = (next: string, metric: string, flags: string, name: string): string =>
    `${zeros} 00 ${zeros} 00 ${next} ${metric} 00000001 00000000 ${flags} ${name}`;

  it('reads default routes with their next hop', () => {
    const text = [
      line('fe800000000000000000000000000001', '00000064', '00000003', 'eth0'),
      line('fe800000000000000000000000000002', '00000032', '00000003', 'wlan0'),
      `fe800000000000000000000000000000 40 ${zeros} 00 ${zeros} 00000100 00000001 00000000 00000001 eth0`,
      line(zeros, '00000064', '00000003', 'lo'),
      line('fe800000000000000000000000000001', '00000064', '00000001', 'eth1'),
    ].join('\n');
    expect(parseLinuxIPv6Routes(text)).toEqual([
      { gatewayAddress: 'fe80::2', metric: 0x32, interfaceName: 'wlan0' },
      { gatewayAddress: 'fe80::1', metric: 0x64, interfaceName: 'eth0' },
    ]);
  });

  it('ignores blank and short lines', () => {
    expect(parseLinuxIPv6Routes('\n\nshort line\n')).toEqual([]);
  });
});

describe('parseMacosRoutes', () => {
  const V4 = `Routing tables

Internet:
Destination        Gateway            Flags           Netif Expire
default            192.168.1.1        UGScg             en0
default            link#14            UCSIg           bridge100
default            10.0.0.1           UGScIg            en1
127                127.0.0.1          UCS               lo0
`;
  const V6 = `Internet6:
Destination                             Gateway                         Flags           Netif Expire
default                                 fe80::1%en0                     UGcg              en0
default                                 fe80::%utun0                    UGcIg           utun0
default                                 fe80::2                         UGcg              en1
`;

  it('reads IPv4 default routes, skipping link and scoped entries', () => {
    expect(parseMacosRoutes(V4, 4)).toEqual([
      { gatewayAddress: '192.168.1.1', metric: 0, interfaceName: 'en0' },
    ]);
  });

  it('reads IPv6 default routes and keeps or adds the zone', () => {
    expect(parseMacosRoutes(V6, 6)).toEqual([
      { gatewayAddress: 'fe80::1%en0', metric: 0, interfaceName: 'en0' },
      { gatewayAddress: 'fe80::2%en1', metric: 0, interfaceName: 'en1' },
    ]);
  });

  it('ignores the wrong family and short lines', () => {
    expect(parseMacosRoutes(V6, 4)).toEqual([]);
    expect(parseMacosRoutes('default 192.168.1.1', 4)).toEqual([]);
  });
});

describe('parseWindowsRoutes', () => {
  const V4 = `===========================================================================
Interface List
 12...00 15 5d 01 02 03 ......Intel(R) Ethernet
===========================================================================

IPv4 Route Table
===========================================================================
Active Routes:
Network Destination        Netmask          Gateway       Interface  Metric
          0.0.0.0          0.0.0.0      192.168.1.1    192.168.1.50     25
          0.0.0.0          0.0.0.0      10.0.0.1       10.0.0.7         5
        127.0.0.0        255.0.0.0         On-link         127.0.0.1    331
      192.168.1.0    255.255.255.0         On-link     192.168.1.50    281
===========================================================================
Persistent Routes:
  None
`;
  const V6 = `IPv6 Route Table
===========================================================================
Active Routes:
 If Metric Network Destination      Gateway
 12    281 ::/0                     fe80::1
  1    331 ::1/128                  On-link
 12    281 2001:db8::/64            On-link
  9     35 ::/0                     fe80::2
`;

  it('reads IPv4 default routes with the interface address, lowest metric first', () => {
    expect(parseWindowsRoutes(V4, 4)).toEqual([
      { gatewayAddress: '10.0.0.1', metric: 5, interfaceAddress: '10.0.0.7' },
      { gatewayAddress: '192.168.1.1', metric: 25, interfaceAddress: '192.168.1.50' },
    ]);
  });

  it('reads IPv6 default routes with the interface index', () => {
    expect(parseWindowsRoutes(V6, 6)).toEqual([
      { gatewayAddress: 'fe80::2', metric: 35, interfaceIndex: 9 },
      { gatewayAddress: 'fe80::1', metric: 281, interfaceIndex: 12 },
    ]);
  });

  it('copes with carriage returns, localized headings, and no default route', () => {
    expect(parseWindowsRoutes(V4.replaceAll('\n', '\r\n'), 4)).toHaveLength(2);
    expect(parseWindowsRoutes('Aktive Routen:\r\n', 4)).toEqual([]);
    expect(parseWindowsRoutes(V6, 4)).toEqual([]);
  });
});
