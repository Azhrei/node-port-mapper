import { PortMappingError, PortMappingErrorCode } from '../errors/port-mapping-error.js';
import type { MappingRequest } from './mapping.js';

const MAX_PORT = 65535;
const MAX_LIFETIME_SECONDS = 4294967295;
const TRANSPORT_PROTOCOLS: readonly string[] = ['TCP', 'UDP'];

function invalid(message: string): PortMappingError {
  return new PortMappingError(PortMappingErrorCode.INVALID_ARGUMENT, message);
}

function checkInteger(name: string, value: number, min: number, max: number): void {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw invalid(
      `${name} must be an integer from ${String(min)} to ${String(max)}, got ${String(value)}`,
    );
  }
}

/**
 * Checks a mapping request and throws `PortMappingError` with code `INVALID_ARGUMENT`
 * if any field is out of range. Every protocol client calls this first so all three
 * agree on what is valid.
 */
export function validateMappingRequest(request: MappingRequest): void {
  checkInteger('internalPort', request.internalPort, 1, MAX_PORT);
  if (request.externalPort !== undefined) {
    checkInteger('externalPort', request.externalPort, 1, MAX_PORT);
  }
  if (!TRANSPORT_PROTOCOLS.includes(request.protocol)) {
    throw invalid(`protocol must be TCP or UDP, got ${request.protocol}`);
  }
  checkInteger('lifetimeSeconds', request.lifetimeSeconds, 1, MAX_LIFETIME_SECONDS);
}
