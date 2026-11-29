import { describe, expect, it } from 'vitest';
import { selectService } from '../src/protocols/upnp/device-description.js';
import {
  WAN_IP_1,
  WAN_IP_2,
  WAN_PPP_1,
  description,
  igd1Description,
  igd2Description,
} from './doubles/upnp-fixtures.js';

const LOCATION = 'http://192.168.1.1:5000/rootDesc.xml';

describe('selectService', () => {
  it('finds the WANIPConnection:2 service of a version 2 router', () => {
    expect(selectService(igd2Description('/ctl/IPConn'), LOCATION)).toEqual({
      serviceType: WAN_IP_2,
      controlUrl: 'http://192.168.1.1:5000/ctl/IPConn',
    });
  });

  it('finds the WANIPConnection:1 service of a version 1 router', () => {
    expect(selectService(igd1Description(), LOCATION)?.serviceType).toBe(WAN_IP_1);
  });

  it('finds a router that only has WANPPPConnection', () => {
    const xml = description({ connections: [[{ type: WAN_PPP_1, controlUrl: '/ppp' }]] });

    expect(selectService(xml, LOCATION)).toEqual({
      serviceType: WAN_PPP_1,
      controlUrl: 'http://192.168.1.1:5000/ppp',
    });
  });

  it('prefers version 2, then IP version 1, then PPP, whatever the document order', () => {
    const xml = description({
      connections: [
        [{ type: WAN_PPP_1, controlUrl: '/ppp' }],
        [{ type: WAN_IP_1, controlUrl: '/ip1' }],
        [{ type: WAN_IP_2, controlUrl: '/ip2' }],
      ],
    });

    expect(selectService(xml, LOCATION)?.controlUrl).toBe('http://192.168.1.1:5000/ip2');
    expect(
      selectService(
        description({
          connections: [
            [{ type: WAN_PPP_1, controlUrl: '/ppp' }],
            [{ type: WAN_IP_1, controlUrl: '/ip1' }],
          ],
        }),
        LOCATION,
      )?.controlUrl,
    ).toBe('http://192.168.1.1:5000/ip1');
  });

  it('takes the first of several connection devices that offer the best type', () => {
    const xml = description({
      connections: [
        [{ type: WAN_IP_1, controlUrl: '/first' }],
        [{ type: WAN_IP_1, controlUrl: '/second' }],
      ],
    });

    expect(selectService(xml, LOCATION)?.controlUrl).toBe('http://192.168.1.1:5000/first');
  });

  it('resolves relative URLs against URLBase when there is one', () => {
    const xml = description({
      urlBase: 'http://192.168.1.1:49152/',
      connections: [[{ type: WAN_IP_1, controlUrl: 'upnp/control/WANIPConn1' }]],
    });

    expect(selectService(xml, LOCATION)?.controlUrl).toBe(
      'http://192.168.1.1:49152/upnp/control/WANIPConn1',
    );
  });

  it('resolves against the location when URLBase is empty', () => {
    const xml = description({
      urlBase: '',
      connections: [[{ type: WAN_IP_1, controlUrl: 'ctl' }]],
    });

    expect(selectService(xml, LOCATION)?.controlUrl).toBe('http://192.168.1.1:5000/ctl');
  });

  it('keeps an absolute control URL, even one on another host, for the caller to judge', () => {
    const xml = description({
      connections: [[{ type: WAN_IP_1, controlUrl: 'http://10.9.9.9/evil' }]],
    });

    expect(selectService(xml, LOCATION)?.controlUrl).toBe('http://10.9.9.9/evil');
  });

  it('returns undefined when there is no WAN connection service', () => {
    expect(selectService(description({ connections: [[]] }), LOCATION)).toBeUndefined();
    expect(selectService(description({ connections: [] }), LOCATION)).toBeUndefined();
  });

  it('honors a custom list of preferred types', () => {
    expect(selectService(igd2Description(), LOCATION, [WAN_IP_1])).toBeUndefined();
    expect(selectService(igd2Description(), LOCATION, [WAN_IP_1, WAN_IP_2])?.serviceType).toBe(
      WAN_IP_2,
    );
  });

  it('ignores services without a control URL', () => {
    const xml = description({ connections: [[{ type: WAN_IP_1, controlUrl: '' }]] });

    expect(selectService(xml, LOCATION)).toBeUndefined();
  });

  it.each([
    ['text that is not XML', 'hello'],
    ['XML with another root', '<html><device/></html>'],
    ['a root without a device', '<root/>'],
    ['a DOCTYPE', '<!DOCTYPE root><root><device/></root>'],
  ])('rejects %s', (_name, xml) => {
    expect(() => selectService(xml, LOCATION)).toThrow(
      expect.objectContaining({ code: 'INVALID_RESPONSE' }),
    );
  });

  it('rejects a control URL that cannot be resolved', () => {
    const xml = description({
      urlBase: 'not a url',
      connections: [[{ type: WAN_IP_1, controlUrl: 'ctl' }]],
    });

    expect(() => selectService(xml, LOCATION)).toThrow(
      expect.objectContaining({ code: 'INVALID_RESPONSE' }),
    );
  });
});
