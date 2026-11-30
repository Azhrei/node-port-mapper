import { describe, expect, it } from 'vitest';
import { NatPmpClient, PcpClient, UpnpFamilyClient, createDefaultClients } from '../src/index.js';
import { FakeClock } from './doubles/fake-clock.js';
import { FakeNetworkTransport } from './doubles/fake-network-transport.js';
import { FakeRandomSource } from './doubles/fake-random-source.js';

describe('createDefaultClients', () => {
  it('builds PCP, NAT-PMP, and UPnP in priority order from shared dependencies', () => {
    const clock = new FakeClock(0);

    const clients = createDefaultClients({
      transport: new FakeNetworkTransport(),
      clock,
      scheduler: clock,
      random: new FakeRandomSource(),
    });

    expect(clients.map((client) => client.natProtocol)).toEqual(['pcp', 'nat-pmp', 'upnp']);
    expect(clients[0]).toBeInstanceOf(PcpClient);
    expect(clients[1]).toBeInstanceOf(NatPmpClient);
    expect(clients[2]).toBeInstanceOf(UpnpFamilyClient);
  });
});
