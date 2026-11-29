# Packaging and tooling

Status: built.

## Goal

Make the repository a publishable npm module with a reproducible build, strict type checking, linting, formatting, and unit tests, before any library features are written.

## Decisions

| Topic           | Decision                                                             | Reason                                                                                                                       |
| --------------- | -------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Package name    | `@azhrei/node-port-mapper`                                           | Scoped, matching the GitHub owner. The owner does not yet own an npm scope, and the name can change before the first publish |
| Module format   | ESM only (`"type": "module"`)                                        | No CommonJS consumers exist. Avoids dual-package hazards                                                                     |
| Runtime target  | Node 22 or newer (`engines.node` is `>=22`)                          | Node 20 reached end of life on 2026-04-30 and the package has no consumers. Node 22, 24, and 26 are supported                |
| Language level  | TypeScript 6, target ES2022, `NodeNext` resolution                   | typescript-eslint does not yet support TypeScript 7                                                                          |
| Test runner     | Vitest 5                                                             | Requires Node 22.12 or newer, which matches the minimum                                                                      |
| Lint and format | ESLint 10 with typescript-eslint strict type-checked rules, Prettier | Strict rules catch async and unsafe-type mistakes early                                                                      |
| License         | `GPL-3.0-or-later`                                                   | The `LICENSE` file is GPL 3. Confirmed by the owner as GPL 3.0 or later                                                      |

## Layout

```mermaid
flowchart LR
    src["src/"] -->|tsc with tsconfig.build.json| dist["dist/ (js and d.ts)"]
    dist --> pack["npm pack"]
    readme["README.md"] --> pack
    license["LICENSE"] --> pack
    pack --> registry["npm registry"]
    test["test/"] -->|vitest run| result["pass or fail"]
    src --> result
    design["design/"] -.->|not published| pack
```

Published tarball contents are controlled by the `files` whitelist: `dist`, `README.md`, and `LICENSE` (plus `package.json`, which npm always includes). Tests, design documents, and tooling config are never published.

## package.json surface

- `exports["."]` exposes `types` (`./dist/index.d.ts`) and `import` (`./dist/index.js`). `./package.json` is also exported. Nothing else is importable, so internal files stay private.
- `main` and `types` mirror the root export for older tooling.
- `sideEffects` is `false` so bundlers can tree-shake.
- `publishConfig.access` is `public`, which scoped packages need.
- The version is `0.0.0` until the first real release.

## TypeScript configuration

- `tsconfig.json` is the strict, no-emit configuration used by the editor, `npm run typecheck`, and ESLint. It covers `src/`, `test/`, `vitest.config.ts`, and `vitest.e2e.config.ts`.
- `tsconfig.build.json` extends it, emits to `dist/` with declarations, and includes only `src/`.
- Strictness extras: `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noImplicitOverride`, `noPropertyAccessFromIndexSignature`, and `verbatimModuleSyntax`.
- Relative imports use the `.js` extension, as NodeNext requires.

## Scripts

| Script                  | Purpose                                                                                                                          |
| ----------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `npm test`              | Run unit tests once with Vitest                                                                                                  |
| `npm run test:watch`    | Vitest in watch mode                                                                                                             |
| `npm run test:coverage` | Unit tests with V8 coverage (`@vitest/coverage-v8`), written to `coverage/`                                                      |
| `npm run test:e2e`      | Owner-run end-to-end tests in `test/e2e/` (`*.e2e.test.ts`), configured by `vitest.e2e.config.ts`. Never run by `npm test` or CI |
| `npm run typecheck`     | `tsc --noEmit`                                                                                                                   |
| `npm run lint`          | ESLint                                                                                                                           |
| `npm run format`        | Prettier write                                                                                                                   |
| `npm run format:check`  | Prettier check                                                                                                                   |
| `npm run build`         | Clean `dist/`, then compile with `tsconfig.build.json`                                                                           |
| `prepublishOnly`        | typecheck, lint, format check, test, then build. Blocks bad publishes                                                            |

## Tests included

`test/packaging.test.ts` guards the publishing metadata (scoped name, ESM, Node 22 engine, `dist` entry points, `files` whitelist, public access) and checks that the entry point imports.

## Publishing steps

1. Confirm the scope and license identifier (see open items).
2. Set a real version, then run `npm publish`. `prepublishOnly` runs the checks and the build.
3. Optionally inspect first with `npm pack --dry-run`.

## Open items and resolutions

- **Scope name:** `@azhrei`, registered by the owner and final. Publishing is on hold until the owner says to proceed.
- **License:** confirmed as `GPL-3.0-or-later`.
- **Author:** `Frank J. Edwards`, set in `package.json`.
- **CI workflow:** wanted by the owner. It is not part of this feature and is tracked as its own planned feature in `architecture.md`, together with npm provenance via OIDC.
- **Node minimum:** raised from 20 to 22 (owner approved). With `@types/node` 22 and Vitest 5, installs no longer need `--legacy-peer-deps`.
