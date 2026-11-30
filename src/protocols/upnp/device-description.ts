import { PortMappingError, PortMappingErrorCode } from '../../errors/port-mapping-error.js';
import { childNamed, childText, childrenNamed, parseXml, type XmlElement } from './xml.js';

/** The WAN connection services that carry port mapping actions, best first. */
export const WAN_SERVICE_TYPES = [
  'urn:schemas-upnp-org:service:WANIPConnection:2',
  'urn:schemas-upnp-org:service:WANIPConnection:1',
  'urn:schemas-upnp-org:service:WANPPPConnection:1',
] as const;

/** The IPv6 firewall service that carries pinhole actions. */
export const FIREWALL_SERVICE_TYPES = [
  'urn:schemas-upnp-org:service:WANIPv6FirewallControl:1',
] as const;

export interface ServiceEndpoint {
  readonly serviceType: string;
  /** An absolute URL. */
  readonly controlUrl: string;
}

function* services(device: XmlElement): Generator<{ serviceType: string; controlUrl: string }> {
  const list = childNamed(device, 'serviceList');
  for (const service of list === undefined ? [] : childrenNamed(list, 'service')) {
    const serviceType = childText(service, 'serviceType');
    const controlUrl = childText(service, 'controlURL');
    if (serviceType !== undefined && controlUrl !== undefined && controlUrl !== '') {
      yield { serviceType, controlUrl };
    }
  }
  const deviceList = childNamed(device, 'deviceList');
  for (const child of deviceList === undefined ? [] : childrenNamed(deviceList, 'device')) {
    yield* services(child);
  }
}

/**
 * Finds the best service in a device description, in the order of `preferred`. When several
 * devices offer the same type, the first in document order wins. Relative URLs are resolved
 * against `URLBase` when the description has one (UDA 1.1 deprecates it but control points
 * must still honor it), otherwise against the URL the description came from.
 *
 * Returns `undefined` when none of the preferred types is present, and throws
 * `INVALID_RESPONSE` for XML that cannot be parsed or a `controlURL` that cannot be resolved.
 */
export function selectService(
  xml: string,
  locationUrl: string,
  preferred: readonly string[] = WAN_SERVICE_TYPES,
): ServiceEndpoint | undefined {
  const root = parseXml(xml);
  const device = childNamed(root, 'device');
  if (root.name !== 'root' || device === undefined) {
    throw new PortMappingError(
      PortMappingErrorCode.INVALID_RESPONSE,
      'the device description has no root device',
    );
  }

  const found = [...services(device)];
  const urlBase = childText(root, 'URLBase');
  for (const serviceType of preferred) {
    const match = found.find((service) => service.serviceType === serviceType);
    if (match !== undefined) {
      try {
        const base = urlBase === undefined || urlBase === '' ? locationUrl : urlBase;
        return { serviceType, controlUrl: new URL(match.controlUrl, base).href };
      } catch (error) {
        throw new PortMappingError(
          PortMappingErrorCode.INVALID_RESPONSE,
          `the control URL ${match.controlUrl} cannot be resolved`,
          { cause: error },
        );
      }
    }
  }
  return undefined;
}
