import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  UpnpClient,
  UpnpFamilyClient,
  UpnpPinholeClient,
  type GatewayTarget,
  type PortMapping,
  type ProtocolClient,
} from '../src/index.js';
import { FakeClock } from './doubles/fake-clock.js';
import { FakeNetworkTransport } from './doubles/fake-network-transport.js';
import { FakeRandomSource } from './doubles/fake-random-source.js';

const v4: GatewayTarget = { interfaceAddress: '192.168.1.2', gatewayAddress: '192.168.1.1' };
const v6: GatewayTarget = { interfaceAddress: '2001:db8::50', gatewayAddress: 'fe80::1%eth0' };

function setup() {
  const clock = new FakeClock(0);
  const transport = new FakeNetworkTransport();
  const calls: string[] = [];
  const record = (family: string, op: string) => (): Promise<never> => {
    calls.push(`${family} ${op}`);
    return Promise.reject(new Error(`${family} ${op}`));
  };
  const ipv4 = new UpnpClient({
    transport,
    clock,
    scheduler: clock,
    random: new FakeRandomSource(),
  });
  const ipv6 = new UpnpPinholeClient({ transport, clock, scheduler: clock });
  for (const [family, client] of [
    ['v4', ipv4],
    ['v6', ipv6],
  ] as const) {
    for (const op of ['probe', 'addMapping', 'renewMapping', 'removeMapping'] as const) {
      Object.defineProperty(client, op, { value: record(family, op) });
    }
  }
  Object.defineProperty(ipv4, 'listMappings', { value: record('v4', 'listMappings') });
  return { client: new UpnpFamilyClient(ipv4, ipv6), calls };
}

const mappingOn = (target: GatewayTarget): PortMapping => ({
  id: 'x',
  natProtocol: 'upnp',
  target,
  protocol: 'TCP',
  internalPort: 1,
  externalPort: 1,
  lifetimeSeconds: 1,
  createdAtMs: 0,
  expiresAtMs: 1000,
});

describe('UpnpFamilyClient', () => {
  it('is a ProtocolClient that identifies itself as upnp', () => {
    expectTypeOf<UpnpFamilyClient>().toExtend<ProtocolClient>();
    expect(setup().client.natProtocol).toBe('upnp');
  });

  it('routes each operation by the address family of the target', async () => {
    const { client, calls } = setup();
    const request = { internalPort: 1, protocol: 'TCP', lifetimeSeconds: 1 } as const;
    for (const [target, family] of [
      [v4, 'v4'],
      [v6, 'v6'],
    ] as const) {
      await client.probe(target).catch(() => undefined);
      await client.addMapping(target, request).catch(() => undefined);
      await client.renewMapping(mappingOn(target)).catch(() => undefined);
      await client.removeMapping(mappingOn(target)).catch(() => undefined);
      expect(calls.splice(0)).toEqual(
        ['probe', 'addMapping', 'renewMapping', 'removeMapping'].map((op) => `${family} ${op}`),
      );
    }
  });

  it('lists IPv4 mappings and says IPv6 pinholes cannot be listed', async () => {
    const { client, calls } = setup();
    await client.listMappings(v4).catch(() => undefined);
    expect(calls).toEqual(['v4 listMappings']);
    await expect(client.listMappings(v6)).rejects.toMatchObject({
      code: 'UNSUPPORTED_PROTOCOL',
      natProtocol: 'upnp',
    });
  });
});
