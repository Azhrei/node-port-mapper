export enum PortMappingErrorCode {
  UNSUPPORTED_PROTOCOL = 'UNSUPPORTED_PROTOCOL',
  NETWORK_TIMEOUT = 'NETWORK_TIMEOUT',
  PORT_IN_USE = 'PORT_IN_USE',
  PERMISSION_DENIED = 'PERMISSION_DENIED',
  ROUTER_ERROR = 'ROUTER_ERROR',
}

export class PortMappingError extends Error {
  constructor(
    public code: PortMappingErrorCode,
    message: string,
    public cause?: unknown
  ) {
    super(message);
    this.name = 'PortMappingError';
  }
}
