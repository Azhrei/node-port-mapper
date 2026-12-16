import { describe, expect, it } from 'vitest';
import {
  REQUIRED_EXPORTS,
  findMissingExports,
  findMissingFiles,
  findUnexpectedFiles,
} from '../scripts/package-rules.mjs';

const goodTarball = [
  'LICENSE',
  'README.md',
  'package.json',
  'dist/index.js',
  'dist/index.d.ts',
  'dist/errors/port-mapping-error.js',
  'dist/errors/port-mapping-error.d.ts',
];

describe('findUnexpectedFiles', () => {
  it('accepts the intended tarball', () => {
    expect(findUnexpectedFiles(goodTarball)).toEqual([]);
  });

  it.each([
    'src/index.ts',
    'test/packaging.test.ts',
    'design/architecture.md',
    'CLAUDE.md',
    '.github/workflows/ci.yml',
    'tsconfig.json',
    'examples/diagnostics-cli/package.json',
    'examples/diagnostics-cli/src/main.ts',
    'dist/index.js.map',
    'dist/notes.txt',
    'dist.js',
  ])('rejects %s', (path) => {
    expect(findUnexpectedFiles([...goodTarball, path])).toEqual([path]);
  });
});

describe('findMissingFiles', () => {
  it('accepts the intended tarball', () => {
    expect(findMissingFiles(goodTarball)).toEqual([]);
  });

  it.each(['LICENSE', 'README.md', 'package.json', 'dist/index.js', 'dist/index.d.ts'])(
    'reports a missing %s',
    (path) => {
      expect(findMissingFiles(goodTarball.filter((file) => file !== path))).toEqual([path]);
    },
  );
});

describe('findMissingExports', () => {
  it('accepts a package that has every required export plus extras', () => {
    expect(findMissingExports([...REQUIRED_EXPORTS, 'somethingElse'])).toEqual([]);
  });

  it('reports each missing export', () => {
    expect(findMissingExports(['PortMappingError'])).toEqual(
      REQUIRED_EXPORTS.filter((name) => name !== 'PortMappingError'),
    );
  });
});
