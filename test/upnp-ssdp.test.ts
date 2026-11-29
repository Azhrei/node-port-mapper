import { describe, expect, it } from 'vitest';
import { buildSearch, parseSearchResponse } from '../src/protocols/upnp/ssdp.js';
import { searchResponse } from './doubles/upnp-fixtures.js';

const decode = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);
const UA = 'node/22 UPnP/1.1 node-port-mapper/1.0';

describe('buildSearch', () => {
  it('builds the multicast form with MX', () => {
    expect(
      decode(buildSearch({ address: '239.255.255.250', port: 1900, mx: 1, userAgent: UA })),
    ).toBe(
      'M-SEARCH * HTTP/1.1\r\n' +
        'HOST: 239.255.255.250:1900\r\n' +
        'MAN: "ssdp:discover"\r\n' +
        'MX: 1\r\n' +
        'ST: urn:schemas-upnp-org:device:InternetGatewayDevice:1\r\n' +
        `USER-AGENT: ${UA}\r\n` +
        '\r\n',
    );
  });

  it('builds the unicast form with the gateway as HOST and no MX', () => {
    const text = decode(buildSearch({ address: '192.168.1.1', port: 1900, userAgent: UA }));

    expect(text).toContain('HOST: 192.168.1.1:1900\r\n');
    expect(text).not.toContain('MX');
    expect(text.endsWith('\r\n\r\n')).toBe(true);
  });

  it('puts IPv6 addresses in brackets', () => {
    expect(decode(buildSearch({ address: 'ff02::c', port: 1900, mx: 1, userAgent: UA }))).toContain(
      'HOST: [ff02::c]:1900\r\n',
    );
  });
});

describe('parseSearchResponse', () => {
  it('reads LOCATION, ST, and USN', () => {
    expect(
      parseSearchResponse(searchResponse({ location: 'http://192.168.1.1:5000/desc.xml' })),
    ).toEqual({
      location: 'http://192.168.1.1:5000/desc.xml',
      searchTarget: 'urn:schemas-upnp-org:device:InternetGatewayDevice:1',
      usn: 'uuid:1234::urn:schemas-upnp-org:device:InternetGatewayDevice:1',
    });
  });

  it('accepts any header case and any device version', () => {
    const data = new TextEncoder().encode(
      'HTTP/1.1 200 OK\r\nlocation:   http://x/d.xml  \r\nst: urn:schemas-upnp-org:device:InternetGatewayDevice:2\r\n\r\n',
    );

    expect(parseSearchResponse(data)).toMatchObject({
      location: 'http://x/d.xml',
      searchTarget: 'urn:schemas-upnp-org:device:InternetGatewayDevice:2',
    });
  });

  it('keeps the first of repeated headers', () => {
    const data = new TextEncoder().encode(
      'HTTP/1.1 200 OK\r\nLOCATION: http://first/\r\nLOCATION: http://second/\r\nST: urn:schemas-upnp-org:device:InternetGatewayDevice:1\r\n\r\n',
    );

    expect(parseSearchResponse(data)?.location).toBe('http://first/');
  });

  it.each([
    ['a missing LOCATION', searchResponse({})],
    ['an empty LOCATION', searchResponse({ location: '' })],
    [
      'another device type',
      searchResponse({ location: 'http://x/', st: 'urn:schemas-upnp-org:device:MediaServer:1' }),
    ],
    ['a non-200 status', searchResponse({ location: 'http://x/', status: '500 Oops' })],
    ['an M-SEARCH echo', new TextEncoder().encode('M-SEARCH * HTTP/1.1\r\nHOST: x\r\n\r\n')],
    ['an empty datagram', new Uint8Array(0)],
    ['an oversized datagram', new Uint8Array(5000).fill(65)],
    ['a missing ST', new TextEncoder().encode('HTTP/1.1 200 OK\r\nLOCATION: http://x/\r\n\r\n')],
  ])('returns undefined for %s', (_name, data) => {
    expect(parseSearchResponse(data)).toBeUndefined();
  });
});
