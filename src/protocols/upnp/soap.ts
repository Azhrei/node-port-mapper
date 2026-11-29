import { PortMappingError, PortMappingErrorCode } from '../../errors/port-mapping-error.js';
import { childNamed, childText, parseXml, type XmlElement } from './xml.js';

/** A value that was reported through a SOAP fault, which is how UPnP reports action errors. */
export interface SoapFault {
  readonly kind: 'fault';
  /** The `errorCode` of the `UPnPError`, or `undefined` when it is missing or not a number. */
  readonly errorCode: number | undefined;
  readonly errorDescription: string;
}

export interface SoapSuccess {
  readonly kind: 'ok';
  /** The out arguments by name, trimmed. */
  readonly values: Readonly<Record<string, string | undefined>>;
}

export type SoapResult = SoapSuccess | SoapFault;

// XML 1.0 cannot carry these characters, so they are dropped.
// eslint-disable-next-line no-control-regex
const INVALID_XML_CHARACTERS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g;

/** Removes characters XML 1.0 cannot carry, then escapes the five markup characters. */
export function escapeXml(value: string): string {
  return value
    .replace(INVALID_XML_CHARACTERS, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** The `SOAPACTION` header value, with its double quotes (UDA 1.1 section 3.2.1). */
export function soapActionHeader(serviceType: string, action: string): string {
  return `"${serviceType}#${action}"`;
}

/**
 * The envelope for one action. `args` are written in the order given, which must be the
 * order of the service description, as unprefixed elements, with escaped values.
 */
export function buildSoapRequest(
  serviceType: string,
  action: string,
  args: readonly (readonly [name: string, value: string])[],
): string {
  const body = args.map(([name, value]) => `<${name}>${escapeXml(value)}</${name}>`).join('');
  return (
    '<?xml version="1.0"?>' +
    '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" ' +
    's:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">' +
    `<s:Body><u:${action} xmlns:u="${escapeXml(serviceType)}">${body}</u:${action}></s:Body>` +
    '</s:Envelope>'
  );
}

function invalid(message: string): PortMappingError {
  return new PortMappingError(PortMappingErrorCode.INVALID_RESPONSE, message, {
    natProtocol: 'upnp',
  });
}

function bodyEntry(root: XmlElement): XmlElement {
  const body = root.name === 'Envelope' ? childNamed(root, 'Body') : undefined;
  const entry = body?.children[0];
  if (entry === undefined) {
    throw invalid('the reply is not a SOAP envelope with a body');
  }
  return entry;
}

/**
 * Reads the reply to `action`. Returns the out arguments for `<action>Response` and the
 * `UPnPError` for a fault, and throws `INVALID_RESPONSE` for anything else.
 */
export function parseSoapResponse(xml: string, action: string): SoapResult {
  const entry = bodyEntry(parseXml(xml));

  if (entry.name === 'Fault') {
    const error = childNamed(childNamed(entry, 'detail') ?? entry, 'UPnPError');
    const code = error === undefined ? undefined : childText(error, 'errorCode');
    const parsed = code === undefined || !/^-?\d+$/.test(code) ? undefined : Number(code);
    return {
      kind: 'fault',
      errorCode: parsed,
      errorDescription:
        (error === undefined ? undefined : childText(error, 'errorDescription')) ?? '',
    };
  }

  if (entry.name !== `${action}Response`) {
    throw invalid(`the reply is not a response to ${action}`);
  }
  const values: Record<string, string> = {};
  for (const child of entry.children) {
    values[child.name] = child.text.trim();
  }
  return { kind: 'ok', values };
}
