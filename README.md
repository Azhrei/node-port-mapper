# @azhrei/node-port-mapper

A modern, modular TypeScript library for managing NAT port mappings across PCP, NAT-PMP, and UPnP. It uses strict dependency injection for testability and a Memento pattern for crash recovery.

> **Status:** early development. The public API is not implemented yet, so there is nothing to import. This file will document API usage as features land. Design documents live in [`design/`](design/).

## Requirements

- Node.js 20 or newer
- ESM only: use `import`, not `require`

## Install

```sh
npm install @azhrei/node-port-mapper
```

## Usage

The protocol clients and `PortManager` are not built yet. What is available today is the shared vocabulary they will use. Full details are in [`design/core-types-and-interfaces.md`](design/core-types-and-interfaces.md).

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

Exports:

- **Types:** `PortMapping`, `MappingRequest`, `GatewayTarget`, `NatProtocol`, `TransportProtocol`. A `PortMapping` is plain data that survives `JSON.stringify` and `JSON.parse`.
- **Errors:** `PortMappingError` with a stable `code` from `PortMappingErrorCode`.
- **Interfaces for dependency injection:** `ProtocolClient`, `NetworkTransport`, `UdpSocket`, and `Clock` (with a `systemClock` default).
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
