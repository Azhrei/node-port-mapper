import { describe, expect, it } from 'vitest';
import {
  buildSoapRequest,
  escapeXml,
  parseSoapResponse,
  soapActionHeader,
} from '../src/protocols/upnp/soap.js';
import { upnpError } from '../src/protocols/upnp/error-codes.js';
import { WAN_IP_2, soapFault, soapOk } from './doubles/upnp-fixtures.js';

describe('soapActionHeader', () => {
  it('quotes the service type, hash, and action', () => {
    expect(soapActionHeader(WAN_IP_2, 'AddPortMapping')).toBe(
      '"urn:schemas-upnp-org:service:WANIPConnection:2#AddPortMapping"',
    );
  });
});

describe('escapeXml', () => {
  it('escapes the five markup characters', () => {
    expect(escapeXml(`<a href="x">Tom & 'Jerry'</a>`)).toBe(
      '&lt;a href=&quot;x&quot;&gt;Tom &amp; &apos;Jerry&apos;&lt;/a&gt;',
    );
  });

  it('drops characters XML cannot carry and keeps tab, newline, and non-ASCII text', () => {
    expect(escapeXml('a\u0000b\u0008c\td\ne\u000bf\u001fé😀')).toBe('abc\td\nefé😀');
  });
});

describe('buildSoapRequest', () => {
  it('builds the envelope with the arguments in the given order', () => {
    expect(
      buildSoapRequest(WAN_IP_2, 'DeletePortMapping', [
        ['NewRemoteHost', ''],
        ['NewExternalPort', '8080'],
        ['NewProtocol', 'TCP'],
      ]),
    ).toBe(
      '<?xml version="1.0"?>' +
        '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" ' +
        's:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">' +
        '<s:Body><u:DeletePortMapping xmlns:u="urn:schemas-upnp-org:service:WANIPConnection:2">' +
        '<NewRemoteHost></NewRemoteHost><NewExternalPort>8080</NewExternalPort><NewProtocol>TCP</NewProtocol>' +
        '</u:DeletePortMapping></s:Body></s:Envelope>',
    );
  });

  it('writes an action without arguments', () => {
    expect(buildSoapRequest(WAN_IP_2, 'GetExternalIPAddress', [])).toContain(
      '<u:GetExternalIPAddress xmlns:u="urn:schemas-upnp-org:service:WANIPConnection:2"></u:GetExternalIPAddress>',
    );
  });

  it('escapes values, so a description cannot break out of its element', () => {
    const xml = buildSoapRequest(WAN_IP_2, 'AddPortMapping', [
      ['NewPortMappingDescription', '</NewPortMappingDescription><x a="1">&'],
    ]);

    expect(xml).toContain(
      '<NewPortMappingDescription>&lt;/NewPortMappingDescription&gt;&lt;x a=&quot;1&quot;&gt;&amp;</NewPortMappingDescription>',
    );
  });
});

describe('parseSoapResponse', () => {
  it('reads the out arguments of a response, trimmed', () => {
    expect(
      parseSoapResponse(
        soapOk(WAN_IP_2, 'AddAnyPortMapping', { NewReservedPort: ' 8081 ' }),
        'AddAnyPortMapping',
      ),
    ).toEqual({ kind: 'ok', values: { NewReservedPort: '8081' } });
  });

  it('reads a response with no out arguments', () => {
    expect(parseSoapResponse(soapOk(WAN_IP_2, 'DeletePortMapping'), 'DeletePortMapping')).toEqual({
      kind: 'ok',
      values: {},
    });
  });

  it('reads the code and description of a fault', () => {
    expect(parseSoapResponse(soapFault(718, 'ConflictInMappingEntry'), 'AddPortMapping')).toEqual({
      kind: 'fault',
      errorCode: 718,
      errorDescription: 'ConflictInMappingEntry',
    });
  });

  it('accepts other namespace prefixes', () => {
    const xml =
      '<e:Envelope xmlns:e="http://schemas.xmlsoap.org/soap/envelope/"><e:Body>' +
      '<x:AddPortMappingResponse xmlns:x="urn:y"/></e:Body></e:Envelope>';

    expect(parseSoapResponse(xml, 'AddPortMapping')).toEqual({ kind: 'ok', values: {} });
  });

  it('gives an undefined code when the fault has no usable error code', () => {
    expect(parseSoapResponse(soapFault('abc'), 'X')).toMatchObject({ errorCode: undefined });
    const bare =
      '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body><s:Fault><faultcode>s:Server</faultcode></s:Fault></s:Body></s:Envelope>';
    expect(parseSoapResponse(bare, 'X')).toEqual({
      kind: 'fault',
      errorCode: undefined,
      errorDescription: '',
    });
  });

  it.each([
    ['text that is not XML', 'nope'],
    ['an XML document that is not an envelope', '<html/>'],
    ['an envelope without a body entry', '<s:Envelope xmlns:s="x"><s:Body/></s:Envelope>'],
    ['a response to another action', soapOk(WAN_IP_2, 'Other')],
  ])('throws INVALID_RESPONSE for %s', (_name, xml) => {
    expect(() => parseSoapResponse(xml, 'AddPortMapping')).toThrow(
      expect.objectContaining({ code: 'INVALID_RESPONSE' }),
    );
  });
});

describe('upnpError', () => {
  it.each([
    [401, 'UNSUPPORTED_PROTOCOL'],
    [402, 'ROUTER_ERROR'],
    [501, 'ROUTER_ERROR'],
    [600, 'ROUTER_ERROR'],
    [601, 'ROUTER_ERROR'],
    [603, 'ROUTER_ERROR'],
    [605, 'ROUTER_ERROR'],
    [606, 'PERMISSION_DENIED'],
    [713, 'ROUTER_ERROR'],
    [714, 'ROUTER_ERROR'],
    [715, 'ROUTER_ERROR'],
    [716, 'ROUTER_ERROR'],
    [718, 'PORT_IN_USE'],
    [724, 'ROUTER_ERROR'],
    [725, 'ROUTER_ERROR'],
    [726, 'ROUTER_ERROR'],
    [727, 'ROUTER_ERROR'],
    [728, 'QUOTA_EXCEEDED'],
    [729, 'PORT_IN_USE'],
    [732, 'ROUTER_ERROR'],
    [733, 'ROUTER_ERROR'],
    [799, 'ROUTER_ERROR'],
  ])('maps error code %i to %s', (errorCode, code) => {
    expect(upnpError(errorCode, 'desc', 'AddPortMapping')).toMatchObject({
      code,
      natProtocol: 'upnp',
      protocolCode: errorCode,
    });
  });

  it('puts the operation and the description in the message', () => {
    expect(upnpError(718, 'ConflictInMappingEntry', 'AddPortMapping').message).toBe(
      'UPnP AddPortMapping failed: conflict in mapping entry (error code 718, ConflictInMappingEntry)',
    );
  });

  it('copes with a missing code', () => {
    const error = upnpError(undefined, '', 'AddPortMapping');

    expect(error.code).toBe('ROUTER_ERROR');
    expect(error.message).toContain('error code missing');
    expect(error).not.toHaveProperty('protocolCode');
  });
});
