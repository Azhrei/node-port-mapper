import { PortMappingError, PortMappingErrorCode } from '../../errors/port-mapping-error.js';

/** Result codes from RFC 6887 section 7.4. */
export const PcpResultCode = {
  SUCCESS: 0,
  UNSUPP_VERSION: 1,
  NOT_AUTHORIZED: 2,
  MALFORMED_REQUEST: 3,
  UNSUPP_OPCODE: 4,
  UNSUPP_OPTION: 5,
  MALFORMED_OPTION: 6,
  NETWORK_FAILURE: 7,
  NO_RESOURCES: 8,
  UNSUPP_PROTOCOL: 9,
  USER_EX_QUOTA: 10,
  CANNOT_PROVIDE_EXTERNAL: 11,
  ADDRESS_MISMATCH: 12,
  EXCESSIVE_REMOTE_PEERS: 13,
} as const;

interface ResultCodeInfo {
  readonly name: string;
  readonly code: PortMappingErrorCode;
}

const RESULT_CODES: Readonly<Record<number, ResultCodeInfo>> = {
  [PcpResultCode.UNSUPP_VERSION]: {
    name: 'unsupported version',
    code: PortMappingErrorCode.UNSUPPORTED_PROTOCOL,
  },
  [PcpResultCode.NOT_AUTHORIZED]: {
    name: 'not authorized (this also means the mapping exists with a different nonce)',
    code: PortMappingErrorCode.PERMISSION_DENIED,
  },
  [PcpResultCode.MALFORMED_REQUEST]: {
    name: 'malformed request (the gateway rejected this client packet)',
    code: PortMappingErrorCode.ROUTER_ERROR,
  },
  [PcpResultCode.UNSUPP_OPCODE]: {
    name: 'unsupported opcode',
    code: PortMappingErrorCode.UNSUPPORTED_PROTOCOL,
  },
  [PcpResultCode.UNSUPP_OPTION]: {
    name: 'unsupported option',
    code: PortMappingErrorCode.UNSUPPORTED_PROTOCOL,
  },
  [PcpResultCode.MALFORMED_OPTION]: {
    name: 'malformed option',
    code: PortMappingErrorCode.ROUTER_ERROR,
  },
  [PcpResultCode.NETWORK_FAILURE]: {
    name: 'network failure',
    code: PortMappingErrorCode.ROUTER_ERROR,
  },
  [PcpResultCode.NO_RESOURCES]: {
    name: 'no resources',
    code: PortMappingErrorCode.QUOTA_EXCEEDED,
  },
  [PcpResultCode.UNSUPP_PROTOCOL]: {
    name: 'unsupported transport protocol',
    code: PortMappingErrorCode.UNSUPPORTED_PROTOCOL,
  },
  [PcpResultCode.USER_EX_QUOTA]: {
    name: 'per-user quota exceeded',
    code: PortMappingErrorCode.QUOTA_EXCEEDED,
  },
  [PcpResultCode.CANNOT_PROVIDE_EXTERNAL]: {
    name: 'cannot provide the external port',
    code: PortMappingErrorCode.PORT_IN_USE,
  },
  [PcpResultCode.ADDRESS_MISMATCH]: {
    name: 'address mismatch (a NAT sits between this host and the gateway)',
    code: PortMappingErrorCode.ROUTER_ERROR,
  },
  [PcpResultCode.EXCESSIVE_REMOTE_PEERS]: {
    name: 'excessive remote peers',
    code: PortMappingErrorCode.QUOTA_EXCEEDED,
  },
};

/**
 * Builds the error for a non-zero result code. `operation` is for the message, for example
 * "mapping request". `errorLifetimeSeconds` is the lifetime field of the error reply, which
 * says how long the failure is expected to last. It becomes `retryAfterSeconds` when positive.
 */
export function pcpError(
  resultCode: number,
  operation: string,
  errorLifetimeSeconds = 0,
): PortMappingError {
  const info = RESULT_CODES[resultCode];
  return new PortMappingError(
    info?.code ?? PortMappingErrorCode.ROUTER_ERROR,
    `PCP ${operation} failed: ${info?.name ?? 'unknown result'} (result code ${String(resultCode)})`,
    {
      natProtocol: 'pcp',
      protocolCode: resultCode,
      ...(errorLifetimeSeconds > 0 ? { retryAfterSeconds: errorLifetimeSeconds } : {}),
    },
  );
}
