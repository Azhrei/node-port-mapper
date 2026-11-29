# Packaging and tooling

Status: built.

## Goal

Make the repository a publishable npm module with a reproducible build, strict type checking, linting, formatting, and unit tests, before any library features are written.

## Decisions

| Topic           | Decision                                                             | Reason                                                                                                                       |
| --------------- | -------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Package name    | `@azhrei/node-port-mapper`                                           | Scoped, matching the GitHub owner. The owner does not yet own an npm scope, and the name can change before the first publish |
| Module format   | ESM only (`"type": "module"`)                                        | No CommonJS consumers exist. Avoids dual-package hazards                                                                     |
| Runtime target  | Node 20 or newer (`engines.node` is `>=20`)                          | Built-in `fetch` and stable `node:` APIs                                                                                     |
| Language level  | TypeScript 6, target ES2022, `NodeNext` resolution                   | typescript-eslint does not yet support TypeScript 7                                                                          |
| Test runner     | Vitest 4                                                             | Vitest 5 requires Node 22 or newer, which would stop tests running on the Node 20 minimum                                    |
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

- `tsconfig.json` is the strict, no-emit configuration used by the editor, `npm run typecheck`, and ESLint. It covers `src/`, `test/`, and `vitest.config.ts`.
- `tsconfig.build.json` extends it, emits to `dist/` with declarations, and includes only `src/`.
- Strictness extras: `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noImplicitOverride`, `noPropertyAccessFromIndexSignature`, and `verbatimModuleSyntax`.
- Relative imports use the `.js` extension, as NodeNext requires.

## Scripts

| Script                 | Purpose                                                               |
| ---------------------- | --------------------------------------------------------------------- |
| `npm test`             | Run unit tests once with Vitest                                       |
| `npm run test:watch`   | Vitest in watch mode                                                  |
| `npm run typecheck`    | `tsc --noEmit`                                                        |
| `npm run lint`         | ESLint                                                                |
| `npm run format`       | Prettier write                                                        |
| `npm run format:check` | Prettier check                                                        |
| `npm run build`        | Clean `dist/`, then compile with `tsconfig.build.json`                |
| `prepublishOnly`       | typecheck, lint, format check, test, then build. Blocks bad publishes |

## Tests included

`test/packaging.test.ts` guards the publishing metadata (scoped name, ESM, Node 20 engine, `dist` entry points, `files` whitelist, public access) and checks that the entry point imports.

## Publishing steps

1. Confirm the scope and license identifier (see open items).
2. Set a real version, then run `npm publish`. `prepublishOnly` runs the checks and the build.
3. Optionally inspect first with `npm pack --dry-run`.

## Open items and resolutions

- **Scope name:** deferred by the owner. `@azhrei` stays a placeholder. Register an npm scope or rename the package before the first publish.
- **License:** confirmed as `GPL-3.0-or-later`.
- **Author:** `Frank J. Edwards`, set in `package.json`.
- **CI workflow:** wanted by the owner. It is not part of this feature and is tracked as its own planned feature in `architecture.md`, together with npm provenance via OIDC.
- **Dev dependency installs** need `--legacy-peer-deps` for Vitest because of an npm 10 resolver bug. `npm ci` is unaffected. Confirmed by the owner.
