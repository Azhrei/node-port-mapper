import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { JsonFileMementoStore, nodeFileApi, type MappingMemento } from '../src/index.js';
import { FakeClock } from './doubles/fake-clock.js';

// These tests touch the real file system, but only inside a fresh temporary directory.

const memento: MappingMemento = {
  version: 1,
  instanceId: 'fedcba9876543210fedcba9876543210',
  createdAtMs: 12,
  mappings: [],
  links: {},
};

let directory = '';

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'port-mapper-'));
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

describe('nodeFileApi', () => {
  it('reads a missing file as undefined and removes a missing file quietly', async () => {
    const path = join(directory, 'none.json');

    expect(await nodeFileApi.readText(path)).toBeUndefined();
    await expect(nodeFileApi.remove(path)).resolves.toBeUndefined();
  });

  it('writes, reads, lists, and removes', async () => {
    const path = join(directory, 'a.txt');
    await nodeFileApi.writeText(path, 'one');

    expect(await nodeFileApi.readText(path)).toBe('one');
    expect(await nodeFileApi.list(directory)).toEqual(['a.txt']);
    await nodeFileApi.remove(path);
    expect(await nodeFileApi.list(directory)).toEqual([]);
  });

  it('truncates an existing file when writing', async () => {
    const path = join(directory, 'a.txt');
    await nodeFileApi.writeText(path, 'a long first version');

    await nodeFileApi.writeText(path, 'short');

    expect(await nodeFileApi.readText(path)).toBe('short');
  });

  it('lists a missing directory as empty and creates nested directories', async () => {
    const nested = join(directory, 'a', 'b');

    expect(await nodeFileApi.list(nested)).toEqual([]);
    await nodeFileApi.makeDirectory(nested);
    await nodeFileApi.makeDirectory(nested);
    expect(await nodeFileApi.list(nested)).toEqual([]);
  });

  it('rethrows other read errors, such as reading a directory', async () => {
    await expect(nodeFileApi.readText(directory)).rejects.toThrow();
  });
});

describe('JsonFileMementoStore on the real file system', () => {
  it('creates the directory, saves, loads, replaces, and clears, keeping one file', async () => {
    const state = join(directory, 'state');
    const clock = new FakeClock(1_700_000_000_000);
    const store = new JsonFileMementoStore({ directory: state, clock });

    expect(await store.load()).toBeUndefined();
    await store.save(memento);
    clock.advanceMs(1);
    await store.save({ ...memento, createdAtMs: 13 });

    expect(await readdir(state)).toEqual(['mappings.001700000000001.json']);
    expect((await store.load())?.createdAtMs).toBe(13);
    await store.clear();
    expect(await readdir(state)).toEqual([]);
  });

  it('recovers from a crash that left a cut-short newest file', async () => {
    const clock = new FakeClock(1_700_000_000_000);
    const store = new JsonFileMementoStore({ directory, clock });
    await store.save(memento);
    await writeFile(join(directory, 'mappings.001700000000500.json'), '{"version":1,');

    expect((await store.load())?.createdAtMs).toBe(12);
  });

  it('rejects when every file is corrupt, without deleting any', async () => {
    await writeFile(join(directory, 'mappings.000000000000001.json'), 'garbage');

    await expect(new JsonFileMementoStore({ directory }).load()).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });

    expect(await readdir(directory)).toEqual(['mappings.000000000000001.json']);
  });

  it('works with the real clock', async () => {
    const store = new JsonFileMementoStore({ directory });

    await store.save(memento);

    expect((await readdir(directory))[0]).toMatch(/^mappings\.\d{15}\.json$/);
    expect(await store.load()).toEqual(memento);
  });
});
