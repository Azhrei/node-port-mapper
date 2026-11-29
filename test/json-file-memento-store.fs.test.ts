import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { JsonFileMementoStore, nodeFileApi, type MappingMemento } from '../src/index.js';

// These tests touch the real file system, but only inside a fresh temporary directory.

const memento: MappingMemento = {
  version: 1,
  instanceId: 'fedcba9876543210fedcba9876543210',
  createdAtMs: 12,
  mappings: [],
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

  it('writes, reads, renames over an existing file, and removes', async () => {
    const first = join(directory, 'a.txt');
    const second = join(directory, 'b.txt');
    await nodeFileApi.writeText(first, 'one');
    await nodeFileApi.writeText(second, 'two');

    await nodeFileApi.rename(first, second);

    expect(await nodeFileApi.readText(second)).toBe('one');
    expect(await nodeFileApi.readText(first)).toBeUndefined();
    await nodeFileApi.remove(second);
    expect(await readdir(directory)).toEqual([]);
  });

  it('truncates an existing file when writing', async () => {
    const path = join(directory, 'a.txt');
    await nodeFileApi.writeText(path, 'a long first version');

    await nodeFileApi.writeText(path, 'short');

    expect(await readFile(path, 'utf8')).toBe('short');
  });

  it('rethrows other read errors, such as reading a directory', async () => {
    await expect(nodeFileApi.readText(directory)).rejects.toThrow();
  });
});

describe('JsonFileMementoStore on the real file system', () => {
  it('saves, loads, replaces, and clears, leaving no temporary file behind', async () => {
    const path = join(directory, 'state.json');
    const store = new JsonFileMementoStore({ path });

    expect(await store.load()).toBeUndefined();
    await store.save(memento);
    await store.save({ ...memento, createdAtMs: 13 });

    expect(await readdir(directory)).toEqual(['state.json']);
    expect((await store.load())?.createdAtMs).toBe(13);
    await store.clear();
    expect(await readdir(directory)).toEqual([]);
  });

  it('rejects a corrupt file without deleting it', async () => {
    const path = join(directory, 'state.json');
    await writeFile(path, 'garbage');

    await expect(new JsonFileMementoStore({ path }).load()).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });

    expect(await readFile(path, 'utf8')).toBe('garbage');
  });
});
