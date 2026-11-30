// Device descriptions and SOAP messages for the UPnP tests, written out by hand so they do
// not depend on the code under test.

const IGD1 = 'urn:schemas-upnp-org:device:InternetGatewayDevice:1';
const IGD2 = 'urn:schemas-upnp-org:device:InternetGatewayDevice:2';

export const WAN_IP_2 = 'urn:schemas-upnp-org:service:WANIPConnection:2';
export const WAN_IP_1 = 'urn:schemas-upnp-org:service:WANIPConnection:1';
export const WAN_PPP_1 = 'urn:schemas-upnp-org:service:WANPPPConnection:1';

export const FIREWALL_1 = 'urn:schemas-upnp-org:service:WANIPv6FirewallControl:1';

export interface ServiceSpec {
  readonly type: string;
  readonly controlUrl: string;
}

/** A device tree: IGD, then WANDevice, then one WANConnectionDevice per entry of `connections`. */
export function description(options: {
  readonly connections: readonly (readonly ServiceSpec[])[];
  readonly urlBase?: string;
  readonly igdType?: string;
  readonly includeLayer3?: boolean;
}): string {
  const service = (spec: ServiceSpec): string =>
    `<service><serviceType>${spec.type}</serviceType><serviceId>urn:upnp-org:serviceId:x</serviceId>` +
    `<controlURL>${spec.controlUrl}</controlURL><eventSubURL>/evt</eventSubURL><SCPDURL>/scpd.xml</SCPDURL></service>`;
  const connection = (services: readonly ServiceSpec[]): string =>
    '<device><deviceType>urn:schemas-upnp-org:device:WANConnectionDevice:1</deviceType>' +
    `<serviceList>${services.map(service).join('')}</serviceList></device>`;
  const layer3 =
    options.includeLayer3 === false
      ? ''
      : `<serviceList>${service({ type: 'urn:schemas-upnp-org:service:Layer3Forwarding:1', controlUrl: '/l3' })}</serviceList>`;
  return (
    '<?xml version="1.0"?>' +
    '<root xmlns="urn:schemas-upnp-org:device-1-0">' +
    '<specVersion><major>1</major><minor>0</minor></specVersion>' +
    (options.urlBase === undefined ? '' : `<URLBase>${options.urlBase}</URLBase>`) +
    `<device><deviceType>${options.igdType ?? IGD1}</deviceType>${layer3}` +
    '<deviceList><device><deviceType>urn:schemas-upnp-org:device:WANDevice:1</deviceType>' +
    `<deviceList>${options.connections.map(connection).join('')}</deviceList>` +
    '</device></deviceList></device></root>'
  );
}

export const igd2Description = (controlUrl = '/ctl/IPConn'): string =>
  description({ igdType: IGD2, connections: [[{ type: WAN_IP_2, controlUrl }]] });

export const igd1Description = (controlUrl = '/ctl/IPConn'): string =>
  description({ connections: [[{ type: WAN_IP_1, controlUrl }]] });

/** A successful reply to `action`, with out arguments. */
export function soapOk(
  serviceType: string,
  action: string,
  values: Readonly<Record<string, string>> = {},
): string {
  const inner = Object.entries(values)
    .map(([name, value]) => `<${name}>${value}</${name}>`)
    .join('');
  return (
    '<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" ' +
    's:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body>' +
    `<u:${action}Response xmlns:u="${serviceType}">${inner}</u:${action}Response>` +
    '</s:Body></s:Envelope>'
  );
}

/** A SOAP fault carrying a `UPnPError`. */
export function soapFault(errorCode: number | string, errorDescription = 'oops'): string {
  return (
    '<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" ' +
    's:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body><s:Fault>' +
    '<faultcode>s:Client</faultcode><faultstring>UPnPError</faultstring><detail>' +
    '<UPnPError xmlns="urn:schemas-upnp-org:control-1-0">' +
    `<errorCode>${String(errorCode)}</errorCode><errorDescription>${errorDescription}</errorDescription>` +
    '</UPnPError></detail></s:Fault></s:Body></s:Envelope>'
  );
}

/** An SSDP search response. */
export function searchResponse(options: {
  readonly location?: string;
  readonly st?: string;
  readonly status?: string;
}): Uint8Array {
  return new TextEncoder().encode(
    [
      `HTTP/1.1 ${options.status ?? '200 OK'}`,
      'CACHE-CONTROL: max-age=1800',
      ...(options.location === undefined ? [] : [`LOCATION: ${options.location}`]),
      'Server: test UPnP/1.0 router/1.0',
      `ST: ${options.st ?? IGD1}`,
      `USN: uuid:1234::${options.st ?? IGD1}`,
      '',
      '',
    ].join('\r\n'),
  );
}

/** An IGD:2 description whose WANConnectionDevice carries the IPv6 firewall service. */
export const firewallDescription = (controlUrl = '/ctl/IPv6Fw'): string =>
  description({
    igdType: IGD2,
    connections: [
      [
        { type: WAN_IP_2, controlUrl: '/ctl/IPConn' },
        { type: FIREWALL_1, controlUrl },
      ],
    ],
  });
