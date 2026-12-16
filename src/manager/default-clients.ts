import { NatPmpClient } from '../protocols/nat-pmp/nat-pmp-client.js';
import { PcpClient } from '../protocols/pcp/pcp-client.js';
import type { ProtocolClient } from '../protocols/protocol-client.js';
import { UpnpClient } from '../protocols/upnp/upnp-client.js';
import { UpnpFamilyClient } from '../protocols/upnp/upnp-family-client.js';
import { UpnpPinholeClient } from '../protocols/upnp/upnp-pinhole-client.js';
import type { DiagnosticNotes } from '../diagnostics/trace-entry.js';
import type { NetworkTransport } from '../network/transport.js';
import type { RandomSource } from '../random/random-source.js';
import type { Clock } from '../time/clock.js';
import type { Scheduler } from '../time/scheduler.js';

export interface DefaultClientDependencies {
  readonly transport: NetworkTransport;
  readonly clock: Clock;
  readonly scheduler: Scheduler;
  readonly random: RandomSource;
  /** Passed to every client, to explain ignored replies and report who answered. */
  readonly diagnostics?: DiagnosticNotes;
}

/**
 * The three real clients, in priority order: PCP, NAT-PMP, then UPnP. The UPnP entry serves
 * IPv4 gateways with port mappings and IPv6 gateways with firewall pinholes.
 */
export function createDefaultClients(deps: DefaultClientDependencies): readonly ProtocolClient[] {
  const notes = deps.diagnostics === undefined ? {} : { diagnostics: deps.diagnostics };
  return [
    new PcpClient(deps),
    new NatPmpClient({
      transport: deps.transport,
      clock: deps.clock,
      scheduler: deps.scheduler,
      ...notes,
    }),
    new UpnpFamilyClient(
      new UpnpClient(deps),
      new UpnpPinholeClient({
        transport: deps.transport,
        clock: deps.clock,
        scheduler: deps.scheduler,
        ...notes,
      }),
    ),
  ];
}
