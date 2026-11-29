import { describe, expect, it } from 'vitest';
import { createMappingId, type MappingIdParts } from '../src/index.js';

const base: MappingIdParts = {
  natProtocol: 'pcp',
  gatewayAddress: '192.168.1.1',
  protocol: 'TCP',
  externalPort: 8080,
};

describe('createMappingId', () => {
  it('builds the persisted id format', () => {
    expect(createMappingId(base)).toBe('pcp/192.168.1.1/TCP/8080');
  });

  it('is deterministic', () => {
    expect(createMappingId({ ...base })).toBe(createMappingId(base));
  });

  it.each<[string, Partial<MappingIdParts>]>([
    ['natProtocol', { natProtocol: 'nat-pmp' }],
    ['gatewayAddress', { gatewayAddress: '10.0.0.1' }],
    ['protocol', { protocol: 'UDP' }],
    ['externalPort', { externalPort: 8081 }],
  ])('differs when %s differs', (_field, change) => {
    expect(createMappingId({ ...base, ...change })).not.toBe(createMappingId(base));
  });

  it('ignores case in IPv6 gateway addresses', () => {
    const upper = createMappingId({ ...base, gatewayAddress: 'FE80::ABCD' });
    const lower = createMappingId({ ...base, gatewayAddress: 'fe80::abcd' });

    expect(upper).toBe(lower);
    expect(upper).toBe('pcp/fe80::abcd/TCP/8080');
  });
});
