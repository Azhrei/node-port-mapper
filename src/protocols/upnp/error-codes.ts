import { PortMappingError, PortMappingErrorCode } from '../../errors/port-mapping-error.js';

interface ErrorInfo {
  readonly name: string;
  readonly code: PortMappingErrorCode;
}

const E = PortMappingErrorCode;

/** Action error codes from UDA 1.1 table 3-3 and the IGD service specifications. */
const ERROR_CODES: Readonly<Record<number, ErrorInfo>> = {
  401: { name: 'invalid action', code: E.UNSUPPORTED_PROTOCOL },
  402: { name: 'invalid arguments (this client sent a bad request)', code: E.ROUTER_ERROR },
  501: { name: 'action failed', code: E.ROUTER_ERROR },
  600: { name: 'argument value invalid', code: E.ROUTER_ERROR },
  601: { name: 'argument value out of range', code: E.ROUTER_ERROR },
  603: { name: 'out of memory (may be temporary)', code: E.ROUTER_ERROR },
  605: { name: 'string argument too long', code: E.ROUTER_ERROR },
  606: { name: 'action not authorized', code: E.PERMISSION_DENIED },
  713: { name: 'specified array index invalid', code: E.ROUTER_ERROR },
  714: { name: 'no such entry in array', code: E.ROUTER_ERROR },
  715: { name: 'wildcard not permitted in source IP', code: E.ROUTER_ERROR },
  716: { name: 'wildcard not permitted in external port', code: E.ROUTER_ERROR },
  701: { name: 'pinhole space exhausted', code: E.QUOTA_EXCEEDED },
  702: { name: 'firewall disabled', code: E.UNSUPPORTED_PROTOCOL },
  703: { name: 'inbound pinholes not allowed', code: E.UNSUPPORTED_PROTOCOL },
  704: { name: 'no such pinhole', code: E.ROUTER_ERROR },
  705: { name: 'protocol not supported', code: E.ROUTER_ERROR },
  706: { name: 'internal port wildcarding not allowed', code: E.ROUTER_ERROR },
  707: { name: 'protocol wildcarding not allowed', code: E.ROUTER_ERROR },
  708: { name: 'wildcard not permitted in source IP', code: E.ROUTER_ERROR },
  709: { name: 'no traffic received', code: E.ROUTER_ERROR },
  718: { name: 'conflict in mapping entry', code: E.PORT_IN_USE },
  724: { name: 'same port values required', code: E.ROUTER_ERROR },
  725: { name: 'only permanent leases supported', code: E.ROUTER_ERROR },
  726: { name: 'remote host only supports wildcard', code: E.ROUTER_ERROR },
  727: { name: 'external port only supports wildcard', code: E.ROUTER_ERROR },
  728: { name: 'no port maps available', code: E.QUOTA_EXCEEDED },
  729: { name: 'conflict with other mechanisms', code: E.PORT_IN_USE },
  732: { name: 'wildcard not permitted in internal port', code: E.ROUTER_ERROR },
  733: { name: 'inconsistent parameters', code: E.ROUTER_ERROR },
};

/**
 * Builds the error for a UPnP action fault. `operation` is for the message, for example
 * "AddPortMapping". `errorCode` may be missing when the fault had no usable `UPnPError`.
 */
export function upnpError(
  errorCode: number | undefined,
  errorDescription: string,
  operation: string,
): PortMappingError {
  const info = errorCode === undefined ? undefined : ERROR_CODES[errorCode];
  const detail = errorDescription === '' ? '' : `, ${errorDescription}`;
  return new PortMappingError(
    info?.code ?? E.ROUTER_ERROR,
    `UPnP ${operation} failed: ${info?.name ?? 'unknown error'} (error code ${String(errorCode ?? 'missing')}${detail})`,
    {
      natProtocol: 'upnp',
      ...(errorCode === undefined ? {} : { protocolCode: errorCode }),
    },
  );
}
