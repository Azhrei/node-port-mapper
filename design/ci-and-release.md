# CI and release workflows

Status: **approved by the owner. `ci.yml`, Dependabot, and the package smoke test are built. `release.yml` is not built yet** (see below).

This feature adds GitHub Actions automation: a CI workflow that verifies every push and pull request, and a release workflow that publishes to npm with provenance and no long-lived token.

## Goals

- Every push and pull request to `develop` or `main` runs the same checks as `prepublishOnly`, on every supported Node version.
- A release is reproducible: it comes from a tagged commit on `main`, passes all checks again, and is published by the workflow, not from a laptop.
- No npm token is stored anywhere. Publishing uses npm trusted publishing (OIDC), which also attaches a provenance attestation linking the package to the commit and workflow run.

## Non-goals

- End-to-end tests. The owner runs those locally. A later feature may add loopback end-to-end tests to CI once the Node transport exists.
- Automatic version bumps and changelog tooling (changesets, release-please). The owner bumps the version by hand for now.
- Repository settings that live outside the repo, such as branch protection. They are listed under "Owner setup" below.

## Workflow overview

```mermaid
flowchart TD
    push["push or pull request to develop or main"] --> ci["ci.yml"]
    ci --> static["static job: typecheck, lint, format check"]
    ci --> matrix["test job per Node version: npm test, build, package smoke test"]
    tag["tag vX.Y.Z pushed on main"] --> release["release.yml"]
    release --> gate["environment approval by the owner"]
    gate --> checks["repeat all checks"]
    checks --> publish["npm publish using OIDC trusted publishing"]
    publish --> notes["create GitHub Release with generated notes"]
```

## `ci.yml`

Triggers: `push` and `pull_request` for `develop` and `main`, plus `workflow_dispatch`. A `concurrency` group per ref cancels superseded runs. Permissions are read-only (`contents: read`).

Two jobs run in parallel on `ubuntu-latest`:

- **`static`** runs once, on the newest LTS Node: `npm ci`, `npm run typecheck`, `npm run lint`, `npm run format:check`. These do not vary by Node version, so repeating them in the matrix only wastes time.
- **`test`** runs in a matrix of Node versions (see decision 1): `npm ci`, `npm test`, `npm run build`, and a package smoke test (see below).

Sketch (action versions are the latest majors I found, to be confirmed when building):

```yaml
name: CI
on:
  push:
    branches: [develop, main]
  pull_request:
    branches: [develop, main]
  workflow_dispatch:
concurrency:
  group: ci-${{ github.ref }}
  cancel-in-progress: true
permissions:
  contents: read
jobs:
  static:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-node@v7
        with: { node-version: 24, cache: npm }
      - run: npm ci
      - run: npm run typecheck
      - run: npm run lint
      - run: npm run format:check
  test:
    runs-on: ubuntu-latest
    strategy:
      fail-fast: false
      matrix:
        node: [22, 24, 26]
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-node@v7
        with: { node-version: '${{ matrix.node }}', cache: npm }
      - run: npm ci
      - run: npm test
      - run: npm run build
      - run: npm run test:package
```

### Package smoke test

`scripts/verify-package.mjs`, run as `npm run test:package`, proves the published artifact works, which unit tests of `src/` cannot:

1. `npm pack` the project into a temporary directory.
2. Create an empty temporary project and `npm install` the tarball into it.
3. Run `import('@azhrei/node-port-mapper')` from Node and check that the expected exports exist.
4. Check the tarball file list contains only `package.json`, `README.md`, `LICENSE`, and `.js` and `.d.ts` files under `dist/`, and that the required files are present.
5. Check that a deep import such as `@azhrei/node-port-mapper/dist/index.js` is blocked by the `exports` map.

This catches a broken `exports` map, a missing `dist` file, or an accidentally published test file on every Node version in the matrix. The package has no runtime dependencies, so the empty install needs no registry access. The file and export rules live in `scripts/package-rules.mjs` (with a `.d.mts` declaration), so `test/package-rules.test.ts` can check them directly, including that stray and missing files are reported. Add a name to `REQUIRED_EXPORTS` there whenever a feature adds a public runtime export.

## `release.yml`

Trigger: pushing a tag that matches `v*.*.*`. Permissions: `contents: write` (to create the GitHub Release) and `id-token: write` (to get the OIDC token). The job runs in a GitHub Environment named `npm-publish` that requires the owner to approve, so a stray tag cannot publish.

Steps:

1. Check out the tagged commit with full history.
2. Fail unless the tag version equals the `version` in `package.json`, and unless the tagged commit is reachable from `main`.
3. Set up Node 24 (it ships npm 11, and trusted publishing needs npm 11.5.1 or later and Node 22.14 or later) and print the npm version. Fail if it is too old.
4. `npm ci`, then the full checks: typecheck, lint, format check, `npm test`, `npm run build`, `npm run test:package`.
5. `npm publish`. There is no token and no `NODE_AUTH_TOKEN`. npm authenticates through OIDC and adds provenance automatically.
6. Create a GitHub Release for the tag with generated notes, using the preinstalled `gh` CLI rather than a third-party action.

The release workflow publishes only. Bumping the version, tagging, and merging `develop` to `main` stay manual steps the owner performs (`npm version`, then push the tag).

### Constraints of trusted publishing

- The trusted publisher is configured per package on npmjs.com (repository `Azhrei/node-port-mapper`, workflow file `release.yml`, optional environment `npm-publish`). The `repository.url` in `package.json` already points at that repository, which provenance requires.
- Community write-ups report that the package must already exist on the registry before a trusted publisher can be added, so the first version has to be published once from the owner's machine. I could not confirm this in npm's own documentation, so verify it at the time.
- `actions/setup-node` with `registry-url` sets a placeholder `NODE_AUTH_TOKEN`. One write-up reports that this can override the OIDC exchange. The first release run is where to check this, and the fix is to leave `registry-url` unset or clear the variable.
- Because no package exists yet (the `@azhrei` scope is registered, but publishing is on hold by the owner), **`release.yml` cannot be tested yet**. The plan is to build `ci.yml` now and `release.yml` after the owner has published the first version by hand.

## Dependabot (`.github/dependabot.yml`)

Weekly updates for the `npm` ecosystem (dev dependencies grouped into one pull request) and for `github-actions`. Two ignore rules protect the pins recorded in `CLAUDE.md`: major updates of `typescript` (typescript-eslint does not support 7 yet, so remove the rule when it does) and major updates of `@types/node` (keep the typings on the major of the minimum Node version, currently 22).

## Risks

- **Workflow file permissions.** GitHub requires extra permission to push files under `.github/workflows/`. If this session's credentials lack it, the push will be refused. In that case I would commit everything else and hand over the workflow files for the owner to commit.
- **Cannot run Actions locally.** I will validate the YAML syntax and, if it can be installed, lint it with `actionlint`, and run every command from the workflow locally. The first real run happens on the owner's repository after pushing.

## Owner setup (outside the repository)

- Branch protection on `main` and `develop`: require the `static` and `test` checks to pass.
- Create the `npm-publish` environment with the owner as required reviewer.
- Publish the first version by hand (the `@azhrei` scope is registered, and the owner will say when), then add the trusted publisher on npmjs.com.

## Decisions for review

1. **Minimum Node version (approved: Node 22).** Node 20 reached end of life on April 30, 2026. Node 22 and 24 are in maintenance, and Node 26 is the current LTS. The package is new and has no consumers, so I recommend **raising `engines.node` to `>=22`**, with a CI matrix of 22, 24, and 26. This also lets us move to Vitest 5, which requires Node 22.12 or later, and drops one Dependabot ignore rule. The alternative is to keep `>=20`, with a matrix of 20, 22, 24, and 26.
2. **Split `static` from the Node matrix.** Recommended.
3. **Package smoke test** (`npm run test:package`) in CI. Recommended.
4. **Release trigger:** a pushed `vX.Y.Z` tag on `main` with an approval environment. The alternative is publishing when a GitHub Release is created. Recommended: the tag, since the version in `package.json` and the tag can be checked against each other.
5. **Trusted publishing (OIDC)** instead of a stored `NPM_TOKEN`. Recommended.
6. **Dependabot** with the ignore rules above. Recommended.
7. **Actions pinned by major tag, first-party `actions/*` only,** with no third-party actions. Recommended. Pinning to commit SHAs is stricter but only matters once a third-party action is used.
8. **Manual versioning and no changelog tool** for now. Recommended.
9. **Operating systems.** Ubuntu only now, with Windows and macOS added when the real network transport exists, since socket behavior is where platforms differ. Recommended.

## Build status

- **Built:** `.github/workflows/ci.yml` (matrix of Node 22, 24, and 26), `.github/dependabot.yml`, `scripts/verify-package.mjs`, `scripts/package-rules.mjs`, the `test:package` script (also run by `prepublishOnly`), and `test/package-rules.test.ts`.
- **Node 22:** `engines`, `@types/node`, Vitest 5, `CLAUDE.md`, `README.md`, and `packaging-and-tooling.md` are updated.
- **Not built:** `release.yml`, until the owner decides to publish and the first version has been published by hand.
- **Not run:** a schema validation of the workflow file. The YAML parses and every command in it was run locally, but the first real run happens on GitHub.

## References

- npm trusted publishing: https://docs.npmjs.com/trusted-publishers
- Trusted publishing announcement: https://github.blog/changelog/2025-07-31-npm-trusted-publishing-with-oidc-is-generally-available/
- Node.js release schedule: https://nodejs.org/about/previous-releases

## Note: dry runs

`npm publish --dry-run` runs `prepublishOnly` with `npm_config_dry_run=true`, which npm passes on to the nested `npm pack` and `npm install` in `scripts/verify-package.mjs`, so no tarball was written and the script failed with ENOENT. The script now sets `npm_config_dry_run=false` for its own npm commands.
