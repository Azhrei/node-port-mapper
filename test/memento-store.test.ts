import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  InMemoryMementoStore,
  JsonFileMementoStore,
  PortMappingError,
  type MappingMemento,
  type MementoStore,
} from '../src/index.js';
import { FakeFileApi } from './doubles/fake-file-api.js';

const memento: MappingMemento = {
  version: 1,
  instanceId: '0123456789abcdef0123456789abcdef',
  createdAtMs: 5,
  mappings: [
    {
      id: 'upnp/192.168.1.1/TCP/8080',
      natProtocol: 'upnp',
      target: { interfaceAddress: '192.168.1.20', gatewayAddress: '192.168.1.1' },
      protocol: 'TCP',
      internalPort: 8080,
      externalPort: 8080,
      lifetimeSeconds: 600,
      createdAtMs: 5,
      expiresAtMs: 600_005,
    },
  ],
};

describe('InMemoryMementoStore', () => {
  it('satisfies MementoStore', () => {
    expectTypeOf<InMemoryMementoStore>().toExtend<MementoStore>();
  });

  it('starts empty, then returns what was saved, then forgets it on clear', async () => {
    const store = new InMemoryMementoStore();
    expect(await store.load()).toBeUndefined();

    await store.save(memento);
    expect(await store.load()).toEqual(memento);

    await store.clear();
    expect(await store.load()).toBeUndefined();
  });

  it('keeps its own copy, so later changes by the caller do not leak in', async () => {
    const store = new InMemoryMementoStore();
    const mutable = structuredClone(memento) as unknown as { mappings: { externalPort: number }[] };
    await store.save(mutable as unknown as MappingMemento);

    const [first] = mutable.mappings;
    if (first !== undefined) {
      first.externalPort = 1;
    }

    expect((await store.load())?.mappings[0]?.externalPort).toBe(8080);
  });

  it('returns a fresh object on every load', async () => {
    const store = new InMemoryMementoStore();
    await store.save(memento);

    expect(await store.load()).not.toBe(await store.load());
  });
});

describe('JsonFileMementoStore', () => {
  const path = '/state/ports.json';

  function setup(): { files: FakeFileApi; store: JsonFileMementoStore } {
    const files = new FakeFileApi();
    return { files, store: new JsonFileMementoStore({ path, files }) };
  }

  it('satisfies MementoStore', () => {
    expectTypeOf<JsonFileMementoStore>().toExtend<MementoStore>();
  });

  it('rejects an empty path', () => {
    expect(() => new JsonFileMementoStore({ path: '' })).toThrow(PortMappingError);
  });

  it('treats a missing file as no snapshot', async () => {
    const { store } = setup();

    await expect(store.load()).resolves.toBeUndefined();
  });

  it('writes a temporary file and renames it over the target', async () => {
    const { files, store } = setup();

    await store.save(memento);

    expect(files.operations).toEqual([`writeText ${path}.tmp`, `rename ${path}.tmp ${path}`]);
    expect(files.files.has(`${path}.tmp`)).toBe(false);
    expect(JSON.parse(files.files.get(path) ?? '')).toEqual(memento);
    await expect(store.load()).resolves.toEqual(memento);
  });

  it('leaves the previous snapshot intact when the write fails, and cleans up', async () => {
    const { files, store } = setup();
    await store.save(memento);
    const before = files.files.get(path);
    files.failNext.add('writeText');

    await expect(store.save({ ...memento, createdAtMs: 99 })).rejects.toThrow('writeText failed');

    expect(files.files.get(path)).toBe(before);
    expect(files.files.has(`${path}.tmp`)).toBe(false);
  });

  it('leaves the previous snapshot intact when the rename fails, and removes the temporary file', async () => {
    const { files, store } = setup();
    await store.save(memento);
    const before = files.files.get(path);
    files.failNext.add('rename');

    await expect(store.save({ ...memento, createdAtMs: 99 })).rejects.toThrow('rename failed');

    expect(files.files.get(path)).toBe(before);
    expect(files.files.has(`${path}.tmp`)).toBe(false);
  });

  it('survives a crash between the write and the rename', async () => {
    const { files, store } = setup();
    await store.save(memento);
    // A crash leaves the temporary file behind and never reaches the rename.
    files.files.set(`${path}.tmp`, '{"half');

    await expect(store.load()).resolves.toEqual(memento);
    await store.save({ ...memento, createdAtMs: 7 });
    expect((await store.load())?.createdAtMs).toBe(7);
  });

  it('rejects a file that is not JSON and leaves it in place', async () => {
    const { files, store } = setup();
    files.files.set(path, '{not json');

    await expect(store.load()).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });

    expect(files.files.get(path)).toBe('{not json');
  });

  it('rejects a file that is JSON but not a snapshot, and leaves it in place', async () => {
    const { files, store } = setup();
    files.files.set(path, JSON.stringify({ version: 2 }));

    await expect(store.load()).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });

    expect(files.files.has(path)).toBe(true);
  });

  it('passes a read failure through', async () => {
    const { files, store } = setup();
    files.failNext.add('readText');

    await expect(store.load()).rejects.toThrow('readText failed');
  });

  it('removes the file and any leftover temporary file on clear', async () => {
    const { files, store } = setup();
    await store.save(memento);
    files.files.set(`${path}.tmp`, 'x');

    await store.clear();

    expect(files.files.size).toBe(0);
    await expect(store.clear()).resolves.toBeUndefined();
  });
});
