import { describe, expect, expectTypeOf, it } from 'vitest';
import { PortMappingError, PortMappingErrorCode } from '../src/index.js';

describe('PortMappingError', () => {
  it('is an Error with the expected name, code, and message', () => {
    const error = new PortMappingError(PortMappingErrorCode.PORT_IN_USE, 'port 8080 is taken');

    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(PortMappingError);
    expect(error.name).toBe('PortMappingError');
    expect(error.code).toBe('PORT_IN_USE');
    expect(error.message).toBe('port 8080 is taken');
  });

  it('carries protocol details when given', () => {
    const error = new PortMappingError(PortMappingErrorCode.ROUTER_ERROR, 'refused', {
      natProtocol: 'upnp',
      protocolCode: 718,
    });

    expect(error.natProtocol).toBe('upnp');
    expect(error.protocolCode).toBe(718);
  });

  it('leaves optional details absent when not given', () => {
    const error = new PortMappingError(PortMappingErrorCode.NETWORK_TIMEOUT, 'no reply');

    expect('natProtocol' in error).toBe(false);
    expect('protocolCode' in error).toBe(false);
    expect('cause' in error).toBe(false);
  });

  it('uses the standard Error.cause', () => {
    const cause = new Error('socket reset');
    const error = new PortMappingError(PortMappingErrorCode.NETWORK_ERROR, 'failed', { cause });

    expect(error.cause).toBe(cause);
  });

  it('keeps a non-Error cause such as an abort reason', () => {
    const error = new PortMappingError(PortMappingErrorCode.ABORTED, 'aborted', {
      cause: 'user cancelled',
    });

    expect(error.cause).toBe('user cancelled');
  });
});

describe('PortMappingErrorCode', () => {
  it('has the documented set of codes, each equal to its key', () => {
    expect(Object.keys(PortMappingErrorCode).sort()).toEqual([
      'ABORTED',
      'GATEWAY_NOT_FOUND',
      'INVALID_ARGUMENT',
      'INVALID_RESPONSE',
      'NETWORK_ERROR',
      'NETWORK_TIMEOUT',
      'PERMISSION_DENIED',
      'PORT_IN_USE',
      'QUOTA_EXCEEDED',
      'ROUTER_ERROR',
      'UNSUPPORTED_PROTOCOL',
    ]);
    for (const [key, value] of Object.entries(PortMappingErrorCode)) {
      expect(value).toBe(key);
    }
  });

  it('is a union of string literals as a type', () => {
    expectTypeOf<PortMappingErrorCode>().toEqualTypeOf<
      | 'INVALID_ARGUMENT'
      | 'ABORTED'
      | 'NETWORK_TIMEOUT'
      | 'NETWORK_ERROR'
      | 'INVALID_RESPONSE'
      | 'UNSUPPORTED_PROTOCOL'
      | 'PERMISSION_DENIED'
      | 'PORT_IN_USE'
      | 'QUOTA_EXCEEDED'
      | 'GATEWAY_NOT_FOUND'
      | 'ROUTER_ERROR'
    >();
  });
});
