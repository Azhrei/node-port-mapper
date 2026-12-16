import { childNamed, childText, parseXml } from '../protocols/upnp/xml.js';
import type { NatProtocol } from '../types/mapping.js';

/** Who answered, as far as the protocol says. PCP and NAT-PMP reveal nothing. */
export interface DeviceIdentity {
  readonly natProtocol: NatProtocol;
  /** The `SERVER` header of the description reply. Often carries a firmware version. */
  readonly server?: string;
  readonly deviceType?: string;
  readonly friendlyName?: string;
  readonly manufacturer?: string;
  readonly modelName?: string;
  readonly modelNumber?: string;
  readonly modelDescription?: string;
  /** Can identify one household. Pseudonymized in reports. */
  readonly serialNumber?: string;
  /** Often contains a MAC address. Pseudonymized in reports. */
  readonly udn?: string;
}

const FIELDS = [
  ['deviceType', 'deviceType'],
  ['friendlyName', 'friendlyName'],
  ['manufacturer', 'manufacturer'],
  ['modelName', 'modelName'],
  ['modelNumber', 'modelNumber'],
  ['modelDescription', 'modelDescription'],
  ['serialNumber', 'serialNumber'],
  ['udn', 'UDN'],
] as const;

/**
 * Reads the identity of the root device of a UPnP description. Returns what is there: the
 * server header alone when the document is missing or cannot be parsed.
 */
export function identityFromDescription(
  xml: string,
  serverHeader: string | undefined,
): DeviceIdentity {
  const fields: Record<string, string> = {};
  try {
    const root = parseXml(xml);
    const device = root.name === 'device' ? root : childNamed(root, 'device');
    if (device !== undefined) {
      for (const [key, element] of FIELDS) {
        const value = childText(device, element);
        if (value !== undefined && value !== '') {
          fields[key] = value;
        }
      }
    }
  } catch {
    // An unreadable description still gives the server header.
  }
  return {
    natProtocol: 'upnp',
    ...(serverHeader === undefined || serverHeader === '' ? {} : { server: serverHeader }),
    ...fields,
  };
}
