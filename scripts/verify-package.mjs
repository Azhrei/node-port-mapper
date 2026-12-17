// Proves the published artifact works, which unit tests of src/ cannot:
// packs the project, checks the tarball contents, installs it into an empty project,
// and imports it the way a consumer would. Run `npm run build` first.

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { findMissingExports, findMissingFiles, findUnexpectedFiles } from './package-rules.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const packageName = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).name;

function run(command, args, cwd) {
  return execFileSync(command, args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
    // `npm publish --dry-run` runs prepublishOnly with npm_config_dry_run=true, which would make
    // the nested `npm pack` and `npm install` write nothing. This script needs the real files.
    env: { ...process.env, npm_config_dry_run: 'false' },
  });
}

const importProbe = `
const names = Object.keys(await import(${JSON.stringify(packageName)}));
let deepImportBlocked = false;
try {
  await import(${JSON.stringify(`${packageName}/dist/index.js`)});
} catch (error) {
  deepImportBlocked = error.code === 'ERR_PACKAGE_PATH_NOT_EXPORTED';
}
console.log(JSON.stringify({ names, deepImportBlocked }));
`;

const work = mkdtempSync(join(tmpdir(), 'verify-package-'));
const problems = [];

try {
  const [info] = JSON.parse(run('npm', ['pack', '--json', '--pack-destination', work], root));
  const paths = info.files.map((file) => file.path);

  for (const path of findUnexpectedFiles(paths)) {
    problems.push(`unexpected file in tarball: ${path}`);
  }
  for (const path of findMissingFiles(paths)) {
    problems.push(`missing file in tarball: ${path} (did you run npm run build?)`);
  }

  if (problems.length === 0) {
    const consumer = join(work, 'consumer');
    mkdirSync(consumer);
    writeFileSync(join(consumer, 'package.json'), '{ "private": true, "type": "module" }\n');
    run(
      'npm',
      ['install', '--no-audit', '--no-fund', '--ignore-scripts', join(work, info.filename)],
      consumer,
    );

    const probe = JSON.parse(run('node', ['--input-type=module', '-e', importProbe], consumer));
    for (const name of findMissingExports(probe.names)) {
      problems.push(`missing runtime export: ${name}`);
    }
    if (!probe.deepImportBlocked) {
      problems.push('deep import of dist/index.js was not blocked by the exports map');
    }
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}

if (problems.length > 0) {
  for (const problem of problems) {
    console.error(`FAIL ${problem}`);
  }
  process.exitCode = 1;
} else {
  console.log(`OK ${packageName} packs, installs, and imports correctly`);
}
