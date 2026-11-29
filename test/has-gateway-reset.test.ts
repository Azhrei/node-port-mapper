import { describe, expect, it } from 'vitest';
import { NatPmpClient, PcpClient, UpnpClient, type PortMapping } from '../src/index.js';
import { FakeClock } from './doubles/fake-clock.js';
import { FakeNetworkTransport } from './doubles/fake-network-transport.js';
import { FakeRandomSource } from './doubles/fake-random-source.js';

const clock = new FakeClock(0);
const transport = new FakeNetworkTransport();

function mappingAt(
  natProtocol: PortMapping['natProtocol'],
  createdAtMs: number,
  epoch: string | undefined,
): PortMapping {
  return {
    id: `${natProtocol}/192.168.1.1/TCP/8080`,
    natProtocol,
    target: { interfaceAddress: '192.168.1.20', gatewayAddress: '192.168.1.1' },
    protocol: 'TCP',
    internalPort: 8080,
    externalPort: 8080,
    lifetimeSeconds: 3600,
    createdAtMs,
    expiresAtMs: createdAtMs + 3_600_000,
    ...(epoch === undefined ? {} : { protocolData: { gatewayEpochSeconds: epoch } }),
  };
}

describe('NatPmpClient.hasGatewayReset', () => {
  const client = new NatPmpClient({ transport, clock, scheduler: clock });

  it('is false when the epoch kept pace', () => {
    expect(
      client.hasGatewayReset(
        mappingAt('nat-pmp', 0, '1000'),
        mappingAt('nat-pmp', 100_000, '1100'),
      ),
    ).toBe(false);
  });

  it('is true when the epoch fell behind by more than the allowance (RFC 6886)', () => {
    expect(
      client.hasGatewayReset(mappingAt('nat-pmp', 0, '1000'), mappingAt('nat-pmp', 100_000, '5')),
    ).toBe(true);
  });

  it('is false when either mapping has no epoch', () => {
    expect(
      client.hasGatewayReset(mappingAt('nat-pmp', 0, undefined), mappingAt('nat-pmp', 1, '1')),
    ).toBe(false);
    expect(
      client.hasGatewayReset(mappingAt('nat-pmp', 0, '1000'), mappingAt('nat-pmp', 1, undefined)),
    ).toBe(false);
  });
});

describe('PcpClient.hasGatewayReset', () => {
  const client = new PcpClient({
    transport,
    clock,
    scheduler: clock,
    random: new FakeRandomSource(),
  });

  it('is false when the epoch kept pace', () => {
    expect(
      client.hasGatewayReset(mappingAt('pcp', 0, '1000'), mappingAt('pcp', 100_000, '1100')),
    ).toBe(false);
  });

  it('is true when the epoch went backwards by more than one second (RFC 6887)', () => {
    expect(
      client.hasGatewayReset(mappingAt('pcp', 0, '1000'), mappingAt('pcp', 100_000, '900')),
    ).toBe(true);
  });

  it('is true when the server clock runs much too fast (RFC 6887 section 8.5)', () => {
    expect(
      client.hasGatewayReset(mappingAt('pcp', 0, '1000'), mappingAt('pcp', 10_000, '1100')),
    ).toBe(true);
  });

  it('is false when either mapping has no epoch', () => {
    expect(client.hasGatewayReset(mappingAt('pcp', 0, undefined), mappingAt('pcp', 1, '1'))).toBe(
      false,
    );
  });
});

describe('UpnpClient', () => {
  it('has no epoch, so it offers no reset check', () => {
    const client = new UpnpClient({
      transport,
      clock,
      scheduler: clock,
      random: new FakeRandomSource(),
    });

    expect('hasGatewayReset' in client).toBe(false);
  });
});
