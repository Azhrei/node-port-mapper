import { describe, expect, it } from 'vitest';
import {
  PortMappingError,
  validateMappingRequest,
  type MappingRequest,
  type TransportProtocol,
} from '../src/index.js';

const valid: MappingRequest = {
  internalPort: 8080,
  protocol: 'TCP',
  lifetimeSeconds: 3600,
};

function expectInvalid(request: MappingRequest, field: string): void {
  let caught: unknown;
  try {
    validateMappingRequest(request);
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(PortMappingError);
  const error = caught as PortMappingError;
  expect(error.code).toBe('INVALID_ARGUMENT');
  expect(error.message).toContain(field);
}

describe('validateMappingRequest', () => {
  it('accepts a minimal valid request', () => {
    expect(() => {
      validateMappingRequest(valid);
    }).not.toThrow();
  });

  it('accepts boundary values', () => {
    expect(() => {
      validateMappingRequest({
        internalPort: 1,
        externalPort: 65535,
        protocol: 'UDP',
        lifetimeSeconds: 1,
      });
    }).not.toThrow();
    expect(() => {
      validateMappingRequest({ ...valid, internalPort: 65535, lifetimeSeconds: 4294967295 });
    }).not.toThrow();
  });

  it.each([0, 65536, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    'rejects internalPort %s',
    (internalPort) => {
      expectInvalid({ ...valid, internalPort }, 'internalPort');
    },
  );

  it.each([0, 65536, -1, 1.5, Number.NaN])('rejects externalPort %s', (externalPort) => {
    expectInvalid({ ...valid, externalPort }, 'externalPort');
  });

  it.each([0, -1, 1.5, 4294967296, Number.NaN, Number.POSITIVE_INFINITY])(
    'rejects lifetimeSeconds %s',
    (lifetimeSeconds) => {
      expectInvalid({ ...valid, lifetimeSeconds }, 'lifetimeSeconds');
    },
  );

  it('rejects an unknown transport protocol', () => {
    expectInvalid({ ...valid, protocol: 'ICMP' as unknown as TransportProtocol }, 'protocol');
  });
});
