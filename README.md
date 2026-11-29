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

`NatPmpClient` is available. PCP, UPnP, a real network transport, and `PortManager` are not built yet, so the transport you pass to `NatPmpClient` is one you supply. Full details are in [`design/core-types-and-interfaces.md`](design/core-types-and-interfaces.md).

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
import { NatPmpClient, systemClock, systemScheduler } from '@azhrei/node-port-mapper';

const client = new NatPmpClient({
  transport, // your NetworkTransport implementation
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

Exports:

- **Types:** `PortMapping`, `MappingRequest`, `GatewayTarget`, `NatProtocol`, `TransportProtocol`. A `PortMapping` is plain data that survives `JSON.stringify` and `JSON.parse`.
- **Errors:** `PortMappingError` with a stable `code` from `PortMappingErrorCode`.
- **Interfaces for dependency injection:** `ProtocolClient`, `NetworkTransport`, `UdpSocket`, and `Clock` and `Scheduler` (with `systemClock` and `systemScheduler` defaults).
- **NAT-PMP:** `NatPmpClient`, `NatPmpClientOptions`, `RetryPolicy`, and the reset helpers `detectGatewayReset` and `epochObservationOf`.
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
