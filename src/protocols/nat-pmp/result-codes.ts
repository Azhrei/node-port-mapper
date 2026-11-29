import { PortMappingError, PortMappingErrorCode } from '../../errors/port-mapping-error.js';

/** Result codes from RFC 6886 section 3.5. */
export const NatPmpResultCode = {
  SUCCESS: 0,
  UNSUPPORTED_VERSION: 1,
  NOT_AUTHORIZED: 2,
  NETWORK_FAILURE: 3,
  OUT_OF_RESOURCES: 4,
  UNSUPPORTED_OPCODE: 5,
} as const;

interface ResultCodeInfo {
  readonly name: string;
  readonly code: PortMappingErrorCode;
}

const RESULT_CODES: Readonly<Record<number, ResultCodeInfo>> = {
  [NatPmpResultCode.UNSUPPORTED_VERSION]: {
    name: 'unsupported version',
    code: PortMappingErrorCode.UNSUPPORTED_PROTOCOL,
  },
  [NatPmpResultCode.NOT_AUTHORIZED]: {
    name: 'not authorized or refused',
    code: PortMappingErrorCode.PERMISSION_DENIED,
  },
  [NatPmpResultCode.NETWORK_FAILURE]: {
    name: 'network failure',
    code: PortMappingErrorCode.ROUTER_ERROR,
  },
  [NatPmpResultCode.OUT_OF_RESOURCES]: {
    name: 'out of resources',
    code: PortMappingErrorCode.QUOTA_EXCEEDED,
  },
  [NatPmpResultCode.UNSUPPORTED_OPCODE]: {
    name: 'unsupported opcode',
    code: PortMappingErrorCode.UNSUPPORTED_PROTOCOL,
  },
};

/** Builds the error for a non-zero result code. `operation` is for the message, for example "mapping request". */
export function natPmpError(resultCode: number, operation: string): PortMappingError {
  const info = RESULT_CODES[resultCode];
  return new PortMappingError(
    info?.code ?? PortMappingErrorCode.ROUTER_ERROR,
    `NAT-PMP ${operation} failed: ${info?.name ?? 'unknown result'} (result code ${String(resultCode)})`,
    { natProtocol: 'nat-pmp', protocolCode: resultCode },
  );
}
