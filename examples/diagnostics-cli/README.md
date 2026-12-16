# diagnostics-cli

An example program that uses `@azhrei/node-port-mapper` to find out why port mapping fails on a router. It is **not part of the published package**: it lives in this repository to show the library in use and to check that the public exports are enough. It imports the library only through its public entry point.

## Build

The example depends on the library in the parent directory, which must be built first.

```sh
npm install        # in the repository root
npm run build      # in the repository root
cd examples/diagnostics-cli
npm install
npm run build
```

## Commands

```sh
node dist/main.js probe                       # the default gateway
node dist/main.js scan                        # every gateway with a default route
node dist/main.js scan --all-interfaces       # also a multicast search out of every interface
node dist/main.js trace --yes-change-router --port 8080 --config my.json
node dist/main.js report saved.json --redact pseudonymize
```

`probe` and `scan` only send probes and ask for the external address. They create no mappings. `trace` adds a mapping that lasts two minutes, optionally checks it from outside (see the guide), and removes it, so it changes router state and needs `--yes-change-router`. It does not wait for a renewal.

Options: `--json`, `--redact none|pseudonymize`, `--out <file>`, `--family 4|6`, `--interface <name>`, `--config <file>`. Exit codes: 0 success, 1 a protocol failure was found, 2 usage error, 3 internal error.

Reports are pseudonymized by default, so they are safe to attach to an issue. They still contain the make and model of your router, which is the point.

See [CONFIG-GUIDE.md](CONFIG-GUIDE.md) for the configuration file and `diagnostics.config.sample.json` for a starting point. The design is in `design/diagnostics.md`.

## Tests

```sh
npm test    # builds, then runs the few tests with node:test
```

These are run by hand. There is no CI job for the examples yet.
