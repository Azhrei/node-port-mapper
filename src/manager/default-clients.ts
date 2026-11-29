import { NatPmpClient } from '../protocols/nat-pmp/nat-pmp-client.js';
import { PcpClient } from '../protocols/pcp/pcp-client.js';
import type { ProtocolClient } from '../protocols/protocol-client.js';
import { UpnpClient } from '../protocols/upnp/upnp-client.js';
import type { NetworkTransport } from '../network/transport.js';
import type { RandomSource } from '../random/random-source.js';
import type { Clock } from '../time/clock.js';
import type { Scheduler } from '../time/scheduler.js';

export interface DefaultClientDependencies {
  readonly transport: NetworkTransport;
  readonly clock: Clock;
  readonly scheduler: Scheduler;
  readonly random: RandomSource;
}

/** The three real clients, in priority order: PCP, NAT-PMP, then UPnP. */
export function createDefaultClients(deps: DefaultClientDependencies): readonly ProtocolClient[] {
  return [
    new PcpClient(deps),
    new NatPmpClient({ transport: deps.transport, clock: deps.clock, scheduler: deps.scheduler }),
    new UpnpClient(deps),
  ];
}
