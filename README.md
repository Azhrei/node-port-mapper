# @azhrei/node-port-mapper

A modern, modular TypeScript library for managing NAT port mappings across PCP, NAT-PMP, and UPnP. It uses strict dependency injection for testability and a Memento pattern for crash recovery.

> **Status:** early development. The public API is not implemented yet, so there is nothing to import. This file will document API usage as features land. Design documents live in [`design/`](design/).

## Requirements

- Node.js 22 or newer
- ESM only: use `import`, not `require`

## Install

```sh
npm install @azhrei/node-port-mapper
```

## Usage

`NatPmpClient`, `PcpClient`, `UpnpClient`, the real network transport, and `PortManager` are available. Full details are in [`design/core-types-and-interfaces.md`](design/core-types-and-interfaces.md).

```ts
import {
  PortMappingError,
  PortMappingErrorCode,
  createMappingId,
  validateMappingRequest,
  type MappingRequest,
  type PortMapping,
} from '@azhrei/node-port-mapper';

const request: MappingRequest = { internalPort: 8080, protocol: 'TCP', lifetimeSeconds: 3600 };

try {
  validateMappingRequest(request);
} catch (error) {
  if (error instanceof PortMappingError && error.code === PortMappingErrorCode.INVALID_ARGUMENT) {
    // fix the request
  }
}

createMappingId({
  natProtocol: 'pcp',
  gatewayAddress: '192.168.1.1',
  protocol: 'TCP',
  externalPort: 8080,
}); // 'pcp/192.168.1.1/TCP/8080'
```

NAT-PMP, with every dependency injected:

```ts
import {
  NatPmpClient,
  NodeNetworkTransport,
  systemClock,
  systemScheduler,
} from '@azhrei/node-port-mapper';

const client = new NatPmpClient({
  transport: new NodeNetworkTransport(), // real UDP and HTTP through node:dgram and node:http
  clock: systemClock,
  scheduler: systemScheduler,
});

const target = { interfaceAddress: '192.168.1.20', gatewayAddress: '192.168.1.1' };

if (await client.probe(target)) {
  const mapping = await client.addMapping(target, request);
  const renewed = await client.renewMapping(mapping); // renew at half the lifetime
  await client.removeMapping(renewed);
}
```

Calls accept `{ signal }` for cancellation. NAT-PMP is IPv4 only.

PCP has the same shape and adds a `random` source for nonces and retry jitter. It supports IPv4 and global IPv6 gateways. The mapping carries its nonce in `protocolData`, which must be kept to renew or delete it later:

```ts
import { PcpClient, systemRandomSource } from '@azhrei/node-port-mapper';

const pcp = new PcpClient({
  transport: new NodeNetworkTransport(),
  clock: systemClock,
  scheduler: systemScheduler,
  random: systemRandomSource,
});
```

UPnP discovers the gateway itself (unicast and multicast SSDP), so it needs no gateway port. It supports IPv4 only (IPv6 is below). It keeps a small in-memory cache of the control endpoint per gateway, and it also offers `listMappings(target)`, which lists the mappings this machine holds on the router:

```ts
import { UpnpClient } from '@azhrei/node-port-mapper';

const upnp = new UpnpClient({
  transport: new NodeNetworkTransport(),
  clock: systemClock,
  scheduler: systemScheduler,
  random: systemRandomSource,
});
```

### PortManager

IPv6 has no NAT, so UPnP over IPv6 opens a firewall pinhole to your host instead of mapping a port. `UpnpPinholeClient` does that through the gateway `WANIPv6FirewallControl:1` service. A pinhole is a `PortMapping` whose `externalPort` equals its `internalPort` and whose `externalAddress` is your global address. Its `protocolData` holds `kind: 'pinhole'` and the gateway `uniqueId`. Pinholes last at most 86400 seconds, they cannot be listed, and an unauthenticated client may only open ports from 1024 up on its own address (otherwise the router answers 606 and you get `PERMISSION_DENIED`):

```ts
const pinholes = new UpnpPinholeClient({
  transport: new NodeNetworkTransport(),
  clock: systemClock,
  scheduler: systemScheduler,
});
const target = { interfaceAddress: '2001:db8::50', gatewayAddress: 'fe80::1%eth0' };
if (await pinholes.probe(target)) {
  const pinhole = await pinholes.addMapping(target, {
    internalPort: 8080,
    protocol: 'TCP',
    lifetimeSeconds: 3600,
  });
}
```

You rarely need the class directly: `PortManager` (below) routes IPv4 targets to `UpnpClient` and IPv6 targets to `UpnpPinholeClient`.

`PortManager` is the object most applications use. It probes PCP, NAT-PMP, and UPnP, uses the best one that answers, keeps every mapping renewed on the RFC 6887 schedule, tells you when a mapping changed or was lost, and can restore mappings after a crash. You give it the target with a locator. `StaticGatewayLocator` takes the addresses you configure. `OsGatewayLocator` reads the default route from the operating system (Linux, macOS, and Windows, IPv4 or IPv6), so `new OsGatewayLocator()` replaces the static one below:

```ts
import {
  JsonFileMementoStore,
  NodeNetworkTransport,
  PortManager,
  StaticGatewayLocator,
  systemClock,
  systemRandomSource,
  systemScheduler,
} from '@azhrei/node-port-mapper';

const manager = new PortManager({
  transport: new NodeNetworkTransport(),
  clock: systemClock,
  scheduler: systemScheduler,
  random: systemRandomSource,
  locator: new StaticGatewayLocator({
    interfaceAddress: '192.168.1.20',
    gatewayAddress: '192.168.1.1',
  }),
  store: new JsonFileMementoStore({ directory: './port-mapper-state' }),
});

manager.subscribe((event) => {
  if (event.type === 'mapping-lost' || event.type === 'error') console.warn(event);
});

// Adopt (or use `policy: 'release'` to remove) mappings left by a crashed run.
await manager.start({ recovery: { policy: 'adopt' } });
const mapping = await manager.addMapping({
  internalPort: 8080,
  protocol: 'TCP',
  lifetimeSeconds: 3600,
});
console.log(mapping.externalAddress, mapping.externalPort);

// The gateway may move a mapping to another port when it renews it. Listen for `mapping-changed`,
// or ask again. The id from addMapping keeps working, both here and in removeMapping.
console.log(manager.getMapping(mapping.id)?.externalPort);

// Removes the mappings and clears the store. `{ removeMappings: false }` keeps them for the next run.
await manager.stop();
```

To try a single protocol against your own router from a checkout, run `npm run build` and then `node scripts/try-nat-pmp.mjs <interface-address> <gateway-address>`, `scripts/try-pcp.mjs` for PCP, `scripts/try-upnp.mjs` for UPnP, `scripts/try-upnp-pinhole.mjs` for IPv6 pinholes, or `scripts/try-gateway-locator.mjs` to see what the operating system locator finds. It only reads unless you add `--add`, which creates a short-lived mapping and removes it again.

Exports:

- **Types:** `PortMapping`, `MappingRequest`, `GatewayTarget`, `NatProtocol`, `TransportProtocol`. A `PortMapping` is plain data that survives `JSON.stringify` and `JSON.parse`.
- **Errors:** `PortMappingError` with a stable `code` from `PortMappingErrorCode`.
- **Interfaces for dependency injection:** `ProtocolClient`, `NetworkTransport`, `UdpSocket`, and `Clock` and `Scheduler` (with `systemClock` and `systemScheduler` defaults).
- **Transport:** `NodeNetworkTransport` implements `NetworkTransport` with `node:dgram` and `node:http`. It binds UDP sockets to a chosen interface and turns every failure into a `PortMappingError`.
- **NAT-PMP:** `NatPmpClient`, `NatPmpClientOptions`, `RetryPolicy`, and the reset helpers `detectGatewayReset` and `epochObservationOf`.
- **PCP:** `PcpClient`, `PcpClientOptions`, `RandomSource` with `systemRandomSource`, and `detectPcpServerReset`. `RetryPolicy` gains `maxDelayMs` and `jitter`, and `PortMappingError` gains `retryAfterSeconds`.
- **UPnP:** `UpnpClient` and `UpnpClientOptions`, `UpnpPinholeClient` with `UpnpPinholeClientOptions` and `FirewallStatus`, and `UpnpFamilyClient`, which routes by address family. `UdpSocketOptions` gains `multicastTtl`.
- **Manager:** `PortManager` with `PortManagerOptions`, `StartOptions`, `StartResult`, `PortManagerEvent`, and `RecoveryReport`. `MappingMemento` with `parseMemento`, `MementoStore` with `InMemoryMementoStore` and `JsonFileMementoStore` (and its `FileApi`, default `nodeFileApi`), `GatewayLocator` with `StaticGatewayLocator` and `OsGatewayLocator` (with its `CommandRunner` and `InterfaceTable` seams), and `createDefaultClients`. `ProtocolClient` gains the optional `hasGatewayReset`.
- **Helpers:** `createMappingId` and `validateMappingRequest`.

## Development

```sh
npm ci
npm test            # unit tests
npm run typecheck
npm run lint
npm run format:check
npm run build
```

## License

GPL-3.0-or-later. See [LICENSE](LICENSE).
