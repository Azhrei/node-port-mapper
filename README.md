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

API documentation will be added here as each feature is built.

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
