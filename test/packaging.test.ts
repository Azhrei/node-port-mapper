import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

interface PackageJson {
  name: string;
  type: string;
  main: string;
  types: string;
  exports: Record<string, Record<string, string> | string>;
  files: string[];
  engines: { node: string };
  publishConfig: { access: string };
}

const pkg = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
) as PackageJson;

describe('package.json publishing metadata', () => {
  it('uses a scoped package name', () => {
    expect(pkg.name).toMatch(/^@[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/);
  });

  it('is published as public', () => {
    expect(pkg.publishConfig.access).toBe('public');
  });

  it('is ESM only and targets Node 22 or newer', () => {
    expect(pkg.type).toBe('module');
    expect(pkg.engines.node).toBe('>=22');
  });

  it('points main, types and the root export at dist', () => {
    expect(pkg.main).toBe('./dist/index.js');
    expect(pkg.types).toBe('./dist/index.d.ts');
    expect(pkg.exports['.']).toEqual({
      types: './dist/index.d.ts',
      import: './dist/index.js',
    });
  });

  it('whitelists only the files that should be published', () => {
    expect(pkg.files).toEqual(['dist', 'README.md', 'LICENSE']);
  });
});

describe('entry point', () => {
  it('can be imported', async () => {
    const entry = await import('../src/index.js');
    expect(entry).toBeDefined();
  });
});
