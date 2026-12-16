# node-port-mapper: working notes for Claude

Repo: github.com/Azhrei/node-port-mapper (default branch `develop`). npm package: `@azhrei/node-port-mapper`.

A modular TypeScript library for managing NAT port mappings across PCP, NAT-PMP, and UPnP. Strict dependency injection for testability, and a Memento pattern for crash recovery.

## Directory structure (always follow)

- `src/` library source. Public entry point is `src/index.ts`. Build output goes to `dist/` (gitignored)
- `test/` Vitest unit tests (`*.test.ts`) and shared test doubles
- `design/` all design documents. One document per feature, including its UML diagrams
- `examples/` example programs that use the library through its public entry point only (the diagnostics command line tool goes here). Each is a separate project, never part of the published package, and never imports from `src/`
- `README.md` how to use the API (not design material)
- `CLAUDE.md` this file. Project notes for Claude live at the top level

## Rules

- Before building new code, refresh existing code from the GitHub repo
- Follow best practices for code generation, design, and formatting (Prettier and ESLint are configured)
- Keep `design/` up to date, including UML diagrams. Use Mermaid, and never use semicolons or apostrophes in Mermaid diagrams
- Render every Mermaid diagram before committing a design doc, and fix any parse error. Install `@mermaid-js/mermaid-cli` in a scratch directory outside the repo and run `mmdc` with a puppeteer config that sets `executablePath` to `/usr/bin/google-chrome` and the `--no-sandbox` args. A second colon inside an edge label (for example `node:dgram`) is a real parse error, commas in members are fine
- Design a new feature in a document for the owner to review before building it, unless the owner explicitly overrides this
- Keep documentation for a feature in a single document. Only create a new document for a new feature
- Run `npm test` (unit tests) on every iteration. Do not run the full suite or any e2e suite unless asked, because the owner runs those locally
- There are no existing consumers, so do not preserve compatibility with prior versions
- Do all development on `develop`. The owner merges `develop` to `main` when cutting releases
- Commit and push to `develop` as each round completes. Commits are authored as Frank J. Edwards <TheFloridaGuy@icloud.com> (set in the repo git config), with the Claude co-author trailer

## Package facts

- License is GPL-3.0-or-later. Author is Frank J. Edwards
- The `@azhrei` npm scope is registered by the owner and is final. Do not publish or build the release workflow until the owner says so (the package will be built and tested for a while first)

## Toolchain decisions

- ESM only, Node 22 or newer (Node 20 reached end of life on 2026-04-30), TypeScript with `NodeNext` module resolution. Relative imports in `src/` and `test/` use the `.js` extension
- Vitest 5 and TypeScript 6 (typescript-eslint does not yet support 7). Keep `@types/node` on the major of the minimum Node version

## Commands

`npm test`, `npm run typecheck`, `npm run lint`, `npm run format:check`, `npm run build`. `prepublishOnly` runs all of them.
