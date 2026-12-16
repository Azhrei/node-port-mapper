import type { InterfaceMap } from '../gateway/interface-table.js';
import type { NetworkTransport } from '../network/transport.js';
import {
  SSDP_MULTICAST_V4,
  SSDP_PORT,
  buildSearch,
  parseSearchResponse,
} from '../protocols/upnp/ssdp.js';
import type { Scheduler } from '../time/scheduler.js';

/** A device that answered a multicast search. */
export interface DiscoveredDevice {
  readonly interfaceName: string;
  readonly interfaceAddress: string;
  /** The sender of the reply. */
  readonly deviceAddress: string;
  readonly location: string;
  readonly searchTarget: string;
}

export interface ScanOptions {
  readonly transport: NetworkTransport;
  readonly scheduler: Scheduler;
  readonly interfaces: InterfaceMap;
  /** How long to listen on each interface. Defaults to 3000. */
  readonly listenMs?: number;
  /** Seconds a device may wait before answering, sent as `MX`. Defaults to 2. */
  readonly mx?: number;
  readonly signal?: AbortSignal;
}

/**
 * Sends a multicast search for Internet Gateway Devices out of every IPv4 interface and
 * collects the answers, so a host with several networks shows which router lives on which.
 * It creates no mappings. An interface that cannot send is skipped.
 */
export async function searchUpnpDevices(options: ScanOptions): Promise<DiscoveredDevice[]> {
  const listenMs = options.listenMs ?? 3000;
  const found: DiscoveredDevice[] = [];
  const tasks: Promise<void>[] = [];
  for (const [name, addresses] of Object.entries(options.interfaces)) {
    for (const entry of addresses ?? []) {
      if (entry.family !== 'IPv4' || entry.internal) {
        continue;
      }
      tasks.push(scanInterface(options, name, entry.address, listenMs, found));
    }
  }
  await Promise.all(tasks);
  return found;
}

async function scanInterface(
  options: ScanOptions,
  interfaceName: string,
  interfaceAddress: string,
  listenMs: number,
  found: DiscoveredDevice[],
): Promise<void> {
  if (options.signal?.aborted === true) {
    return;
  }
  let socket;
  try {
    socket = await options.transport.openUdpSocket({
      localAddress: interfaceAddress,
      multicastTtl: 2,
    });
  } catch {
    return;
  }
  try {
    const stop = socket.onMessage((message) => {
      const response = parseSearchResponse(message.data);
      if (response !== undefined) {
        found.push({
          interfaceName,
          interfaceAddress,
          deviceAddress: message.address,
          location: response.location,
          searchTarget: response.searchTarget,
        });
      }
    });
    try {
      await socket.send(
        buildSearch({
          address: SSDP_MULTICAST_V4,
          port: SSDP_PORT,
          mx: options.mx ?? 2,
          userAgent: 'node-port-mapper diagnose',
        }),
        SSDP_PORT,
        SSDP_MULTICAST_V4,
      );
    } catch {
      return;
    }
    await new Promise<void>((resolve) => {
      let cancel: () => void = () => undefined;
      const done = (): void => {
        cancel();
        options.signal?.removeEventListener('abort', done);
        resolve();
      };
      cancel = options.scheduler.setTimeout(done, listenMs);
      options.signal?.addEventListener('abort', done, { once: true });
    });
    stop();
  } finally {
    socket.close();
  }
}
