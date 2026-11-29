import { describe, expect, expectTypeOf, it } from 'vitest';
import type {
  CallOptions,
  Clock,
  GatewayTarget,
  HttpRequest,
  MappingRequest,
  NatProtocol,
  NetworkTransport,
  PortMapping,
  ProtocolClient,
  TransportProtocol,
  UdpSocket,
} from '../src/index.js';
import { systemClock } from '../src/index.js';

const full: PortMapping = {
  id: 'upnp/192.168.1.1/TCP/8080',
  natProtocol: 'upnp',
  target: { interfaceAddress: '192.168.1.20', gatewayAddress: '192.168.1.1' },
  protocol: 'TCP',
  internalPort: 8080,
  externalPort: 8080,
  externalAddress: '203.0.113.7',
  lifetimeSeconds: 3600,
  createdAtMs: 1_700_000_000_000,
  expiresAtMs: 1_700_003_600_000,
  description: 'my app',
  protocolData: { nonce: '00112233445566778899aabb' },
};

const minimal: PortMapping = {
  id: 'nat-pmp/192.168.1.1/UDP/9000',
  natProtocol: 'nat-pmp',
  target: { interfaceAddress: '192.168.1.20', gatewayAddress: '192.168.1.1' },
  protocol: 'UDP',
  internalPort: 9000,
  externalPort: 9000,
  lifetimeSeconds: 7200,
  createdAtMs: 0,
  expiresAtMs: 7_200_000,
};

describe('PortMapping', () => {
  it.each([
    ['all fields', full],
    ['required fields only', minimal],
  ])('survives a JSON round trip with %s', (_name, mapping) => {
    expect(JSON.parse(JSON.stringify(mapping))).toEqual(mapping);
  });
});

describe('systemClock', () => {
  it('reports the current time in epoch milliseconds', () => {
    const before = Date.now();
    const now = systemClock.nowMs();
    expect(now).toBeGreaterThanOrEqual(before);
    expect(now).toBeLessThanOrEqual(Date.now());
  });
});

describe('type shapes', () => {
  it('has the documented scalar types', () => {
    expectTypeOf<TransportProtocol>().toEqualTypeOf<'TCP' | 'UDP'>();
    expectTypeOf<NatProtocol>().toEqualTypeOf<'pcp' | 'nat-pmp' | 'upnp'>();
  });

  it('describes a mapping request', () => {
    expectTypeOf<MappingRequest['externalPort']>().toEqualTypeOf<number | undefined>();
    expectTypeOf<MappingRequest['lifetimeSeconds']>().toEqualTypeOf<number>();
    expectTypeOf<MappingRequest['description']>().toEqualTypeOf<string | undefined>();
  });

  it('describes a mapping', () => {
    expectTypeOf<PortMapping['target']>().toEqualTypeOf<GatewayTarget>();
    expectTypeOf<PortMapping['createdAtMs']>().toEqualTypeOf<number>();
    expectTypeOf<PortMapping['expiresAtMs']>().toEqualTypeOf<number>();
    expectTypeOf<PortMapping['externalAddress']>().toEqualTypeOf<string | undefined>();
    expectTypeOf<PortMapping['protocolData']>().toEqualTypeOf<
      Readonly<Record<string, string>> | undefined
    >();
  });

  it('describes the ProtocolClient contract', () => {
    expectTypeOf<ProtocolClient['natProtocol']>().toEqualTypeOf<NatProtocol>();
    expectTypeOf<ProtocolClient['probe']>().toEqualTypeOf<
      (target: GatewayTarget, options?: CallOptions) => Promise<boolean>
    >();
    expectTypeOf<ProtocolClient['addMapping']>().toEqualTypeOf<
      (
        target: GatewayTarget,
        request: MappingRequest,
        options?: CallOptions,
      ) => Promise<PortMapping>
    >();
    expectTypeOf<ProtocolClient['renewMapping']>().toEqualTypeOf<
      (mapping: PortMapping, options?: CallOptions) => Promise<PortMapping>
    >();
    expectTypeOf<ProtocolClient['removeMapping']>().toEqualTypeOf<
      (mapping: PortMapping, options?: CallOptions) => Promise<void>
    >();
    expectTypeOf<ProtocolClient['listMappings']>().toEqualTypeOf<
      | ((target: GatewayTarget, options?: CallOptions) => Promise<readonly PortMapping[]>)
      | undefined
    >();
  });

  it('describes the NetworkTransport contract', () => {
    expectTypeOf<NetworkTransport['openUdpSocket']>().returns.resolves.toEqualTypeOf<UdpSocket>();
    expectTypeOf<NetworkTransport['httpRequest']>().parameter(0).toEqualTypeOf<HttpRequest>();
    expectTypeOf<UdpSocket['onMessage']>().returns.toEqualTypeOf<() => void>();
  });

  it('describes the Clock contract', () => {
    expectTypeOf<Clock['nowMs']>().toEqualTypeOf<() => number>();
  });
});
