import { describe, expect, it } from 'vitest';
import { PortMappingError } from '../src/index.js';
import {
  UpnpGatewayAccess,
  isSafeUrl,
  splitZone,
} from '../src/protocols/upnp/upnp-gateway-access.js';
import { FakeClock } from './doubles/fake-clock.js';
import { FakeNetworkTransport } from './doubles/fake-network-transport.js';

const v4 = { interfaceAddress: '192.168.1.20', gatewayAddress: '192.168.1.1' };
const v6 = { interfaceAddress: '2001:db8:0:1::50', gatewayAddress: 'fe80::1%eth0' };

describe('splitZone', () => {
  it('separates the zone from the address', () => {
    expect(splitZone('fe80::1%eth0')).toEqual({ host: 'fe80::1', zoneId: 'eth0' });
    expect(splitZone('192.168.1.1')).toEqual({ host: '192.168.1.1' });
  });
});

describe('isSafeUrl', () => {
  it('accepts http on the gateway for IPv4, and nothing else', () => {
    expect(isSafeUrl('http://192.168.1.1:5000/x', v4)).toBe(true);
    expect(isSafeUrl('https://192.168.1.1:5000/x', v4)).toBe(false);
    expect(isSafeUrl('http://192.168.1.2:5000/x', v4)).toBe(false);
    expect(isSafeUrl('http://[2001:db8::1]/x', v4)).toBe(false);
    expect(isSafeUrl('not a url', v4)).toBe(false);
  });

  it('accepts the link local gateway with or without brackets, case, and zone', () => {
    expect(isSafeUrl('http://[fe80::1]:5000/x', v6)).toBe(true);
    expect(isSafeUrl('http://[FE80:0:0:0:0:0:0:1]:5000/x', v6)).toBe(true);
    expect(isSafeUrl('http://[fe80::2]:5000/x', v6)).toBe(false);
  });

  it('accepts a global address on the interface /64 and rejects others', () => {
    expect(isSafeUrl('http://[2001:db8:0:1::1]:5000/x', v6)).toBe(true);
    expect(isSafeUrl('http://[2001:db8:0:2::1]:5000/x', v6)).toBe(false);
    expect(isSafeUrl('http://[fd00::1]:5000/x', v6)).toBe(false);
    expect(isSafeUrl('http://192.168.1.1:5000/x', v6)).toBe(false);
  });

  it('does not use the /64 rule for an IPv4 interface', () => {
    expect(isSafeUrl('http://[2001:db8::1]/x', { ...v4, gatewayAddress: '192.168.1.1' })).toBe(
      false,
    );
  });
});

describe('UpnpGatewayAccess', () => {
  const make = (family: 4 | 6) => {
    const clock = new FakeClock(0);
    return new UpnpGatewayAccess({
      transport: new FakeNetworkTransport(),
      scheduler: clock,
      serviceTypes: [],
      family,
    });
  };

  it('knows which targets belong to its family', () => {
    expect(make(4).matchesFamily(v4)).toBe(true);
    expect(make(4).matchesFamily(v6)).toBe(false);
    expect(make(6).matchesFamily(v6)).toBe(true);
    expect(make(6).matchesFamily(v4)).toBe(false);
    expect(
      make(6).matchesFamily({ interfaceAddress: '2001:db8::1', gatewayAddress: '192.168.1.1' }),
    ).toBe(false);
  });

  it('rejects a bad SSDP port', () => {
    const clock = new FakeClock(0);
    expect(
      () =>
        new UpnpGatewayAccess({
          transport: new FakeNetworkTransport(),
          scheduler: clock,
          serviceTypes: [],
          family: 4,
          ssdpPort: 0,
        }),
    ).toThrow(PortMappingError);
  });
});
