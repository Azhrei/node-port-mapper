import { nodeInterfaceTable, type InterfaceTable } from '../gateway/interface-table.js';
import type { GatewayLocator } from '../manager/gateway-locator.js';
import { createDefaultClients } from '../manager/default-clients.js';
import type { NetworkTransport } from '../network/transport.js';
import { PortMappingError } from '../errors/port-mapping-error.js';
import type { ProtocolClient } from '../protocols/protocol-client.js';
import type { RandomSource } from '../random/random-source.js';
import type { Clock } from '../time/clock.js';
import type { Scheduler } from '../time/scheduler.js';
import type { GatewayTarget } from '../types/gateway.js';
import { DiagnosticsCollector } from './collector.js';
import { classifyAddress, type AddressKind } from './redaction.js';
import type { GatewayDiagnosis, ProtocolOutcome } from './report.js';
import { searchUpnpDevices, type DiscoveredDevice } from './scan.js';
import { TracingTransport } from './tracing-transport.js';
import type { DiagnosticNotes } from './trace-entry.js';

export interface ClientDependencies {
  readonly transport: NetworkTransport;
  readonly clock: Clock;
  readonly scheduler: Scheduler;
  readonly random: RandomSource;
  readonly diagnostics: DiagnosticNotes;
}

export interface DiagnoseOptions {
  readonly transport: NetworkTransport;
  readonly clock: Clock;
  readonly scheduler: Scheduler;
  readonly random: RandomSource;
  readonly locator: GatewayLocator;
  /** Where the trace goes. A new collector is made when omitted. */
  readonly collector?: DiagnosticsCollector;
  /**
   * `default` looks at the gateways of the default routes. `all` also sends a multicast
   * search out of every interface, to find routers that no default route points to.
   */
  readonly interfaces?: 'default' | 'all';
  /** Lists the interfaces for `all`. Defaults to `os.networkInterfaces()`. */
  readonly interfaceTable?: InterfaceTable;
  /** How long the multicast search listens on each interface. */
  readonly scanListenMs?: number;
  /** Replaces the real clients, for tests. */
  readonly createClients?: (deps: ClientDependencies) => readonly ProtocolClient[];
  readonly signal?: AbortSignal;
}

export interface DiagnoseResult {
  readonly gateways: readonly GatewayDiagnosis[];
  /** Devices that answered the multicast search of `interfaces: 'all'`. */
  readonly devices: readonly DiscoveredDevice[];
  /** Holds the trace. Pass it to `buildReport` along with `gateways`. */
  readonly collector: DiagnosticsCollector;
}

function toCode(error: unknown): { code: string; message: string } {
  if (error instanceof PortMappingError) {
    return { code: error.code, message: error.message };
  }
  const message = error instanceof Error ? error.message : String(error);
  return { code: error instanceof Error ? error.name : 'Error', message };
}

/** Plain statements about what the findings suggest. */
export function hintsFor(
  protocols: readonly ProtocolOutcome[],
  externalAddresses: readonly string[],
): string[] {
  const hints: string[] = [];
  if (!protocols.some((outcome) => outcome.answered)) {
    hints.push(
      'no protocol answered: the router may have PCP, NAT-PMP, and UPnP turned off, or a firewall may be dropping the replies',
    );
  }
  for (const outcome of protocols) {
    if (outcome.error !== undefined) {
      hints.push(`${outcome.natProtocol} failed locally with ${outcome.error.code}`);
    }
  }
  for (const address of new Set(externalAddresses)) {
    const kind = classifyAddress(address);
    if (kind === 'private') {
      hints.push(
        `the external address ${address} is a private address: another router is probably in front of this one (double NAT), so mappings will not be reachable from the internet`,
      );
    } else if (kind === 'cgnat') {
      hints.push(
        `the external address ${address} is in the carrier shared range: the provider uses carrier grade NAT, so mappings will not be reachable from the internet`,
      );
    } else if (
      kind === 'link-local' ||
      kind === 'loopback' ||
      kind === 'unspecified' ||
      kind === 'documentation'
    ) {
      hints.push(
        `the router reports ${address} as its external address, which cannot be reached: it may not be connected to the internet`,
      );
    }
  }
  if (new Set(externalAddresses).size > 1) {
    hints.push('the protocols report different external addresses');
  }
  return hints;
}

async function listTargets(
  locator: GatewayLocator,
  signal: AbortSignal | undefined,
): Promise<readonly GatewayTarget[]> {
  const options = signal === undefined ? {} : { signal };
  if (locator.locateAll !== undefined) {
    return locator.locateAll(options);
  }
  return [await locator.locate(options)];
}

function interfaceNameOf(table: InterfaceTable, address: string): string | undefined {
  for (const [name, entries] of Object.entries(table())) {
    if (entries?.some((entry) => entry.address === address) === true) {
      return name;
    }
  }
  return undefined;
}

async function diagnoseOne(
  options: DiagnoseOptions,
  collector: DiagnosticsCollector,
  table: InterfaceTable,
  target: GatewayTarget,
): Promise<GatewayDiagnosis> {
  const scoped = collector.scoped(target.gatewayAddress);
  const transport = new TracingTransport(options.transport, scoped, { clock: options.clock });
  const deps: ClientDependencies = {
    transport,
    clock: options.clock,
    scheduler: options.scheduler,
    random: options.random,
    diagnostics: scoped,
  };
  const clients = (options.createClients ?? createDefaultClients)(deps);
  const callOptions = options.signal === undefined ? {} : { signal: options.signal };

  const outcomes = await Promise.all(
    clients.map(async (client): Promise<ProtocolOutcome> => {
      const started = options.clock.nowMs();
      try {
        const answered = await client.probe(target, callOptions);
        return {
          natProtocol: client.natProtocol,
          answered,
          elapsedMs: options.clock.nowMs() - started,
        };
      } catch (error) {
        if (options.signal?.aborted === true) {
          throw error;
        }
        return {
          natProtocol: client.natProtocol,
          answered: false,
          elapsedMs: options.clock.nowMs() - started,
          error: toCode(error),
        };
      }
    }),
  );

  const externals: string[] = [];
  for (const client of clients) {
    const answered = outcomes.find(
      (outcome) => outcome.natProtocol === client.natProtocol,
    )?.answered;
    if (answered !== true || client.getExternalAddress === undefined) {
      continue;
    }
    try {
      externals.push(await client.getExternalAddress(target, callOptions));
    } catch (error) {
      if (options.signal?.aborted === true) {
        throw error;
      }
      scoped.note('diagnose', `${client.natProtocol} could not report an external address`, {
        error: toCode(error),
      });
    }
  }

  const external = externals[0];
  const kind = external === undefined ? undefined : classifyAddress(external);
  const identity = collector.identityOf(target.gatewayAddress);
  const name = interfaceNameOf(table, target.interfaceAddress);
  return {
    gatewayAddress: target.gatewayAddress,
    interfaceAddress: target.interfaceAddress,
    ...(name === undefined ? {} : { interfaceName: name }),
    protocols: outcomes,
    ...(identity === undefined ? {} : { identity }),
    ...(external === undefined ? {} : { externalAddress: external }),
    ...(kind === undefined ? {} : { externalKind: kind satisfies AddressKind }),
    hints: hintsFor(outcomes, externals),
  };
}

/**
 * Looks at every gateway the host could use and reports what each one answers, who it says
 * it is, and what external address it shows. Creates no mappings. See
 * `design/diagnostics.md`.
 */
export async function diagnose(options: DiagnoseOptions): Promise<DiagnoseResult> {
  const collector = options.collector ?? new DiagnosticsCollector({ clock: options.clock });
  const table = options.interfaceTable ?? nodeInterfaceTable;
  const targets = await listTargets(options.locator, options.signal);

  const gateways: GatewayDiagnosis[] = [];
  for (const target of targets) {
    gateways.push(await diagnoseOne(options, collector, table, target));
  }

  const devices =
    options.interfaces === 'all'
      ? await searchUpnpDevices({
          transport: new TracingTransport(options.transport, collector, { clock: options.clock }),
          scheduler: options.scheduler,
          interfaces: table(),
          ...(options.scanListenMs === undefined ? {} : { listenMs: options.scanListenMs }),
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        })
      : [];
  for (const device of devices) {
    collector.note('scan', 'a device answered the multicast search', {
      interface: device.interfaceName,
      device: device.deviceAddress,
      location: device.location,
    });
  }
  return { gateways, devices, collector };
}
