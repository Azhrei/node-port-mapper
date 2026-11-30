import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  InMemoryMementoStore,
  JsonFileMementoStore,
  PortMappingError,
  type MappingMemento,
  type MementoStore,
} from '../src/index.js';
import { FakeClock } from './doubles/fake-clock.js';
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
  links: {},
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
  const directory = '/state';
  const name = (stamp: number): string =>
    `${directory}/mappings.${String(stamp).padStart(15, '0')}.json`;

  function setup(startMs = 1000): {
    files: FakeFileApi;
    clock: FakeClock;
    store: JsonFileMementoStore;
  } {
    const files = new FakeFileApi();
    const clock = new FakeClock(startMs);
    return { files, clock, store: new JsonFileMementoStore({ directory, files, clock }) };
  }

  it('satisfies MementoStore', () => {
    expectTypeOf<JsonFileMementoStore>().toExtend<MementoStore>();
  });

  it('rejects an empty directory and a bad base name', () => {
    expect(() => new JsonFileMementoStore({ directory: '' })).toThrow(PortMappingError);
    expect(() => new JsonFileMementoStore({ directory, baseName: '../x' })).toThrow(/baseName/);
    expect(() => new JsonFileMementoStore({ directory, baseName: 'a.b' })).toThrow(/baseName/);
  });

  it('treats a missing or empty directory as no snapshot', async () => {
    const { store } = setup();

    await expect(store.load()).resolves.toBeUndefined();
  });

  it('writes a new file named with the time, creating the directory, and never renames', async () => {
    const { files, store } = setup(5000);

    await store.save(memento);

    expect(files.directories.has(directory)).toBe(true);
    expect([...files.files.keys()]).toEqual([name(5000)]);
    expect(files.operations.some((operation) => operation.startsWith('rename'))).toBe(false);
    await expect(store.load()).resolves.toEqual(memento);
  });

  it('deletes the older files only after the new one is written', async () => {
    const { files, clock, store } = setup(1000);
    await store.save(memento);
    clock.advanceMs(1000);

    await store.save({ ...memento, createdAtMs: 9 });

    expect([...files.files.keys()]).toEqual([name(2000)]);
    const operations = files.operations.filter((operation) =>
      /^(writeText|remove)/.test(operation),
    );
    expect(operations.slice(-2)).toEqual([`writeText ${name(2000)}`, `remove ${name(1000)}`]);
  });

  it('gives two saves in the same millisecond different, ordered names', async () => {
    const { files, store } = setup(1000);

    await store.save(memento);
    await store.save({ ...memento, createdAtMs: 2 });

    expect([...files.files.keys()]).toEqual([name(1001)]);
    expect((await store.load())?.createdAtMs).toBe(2);
  });

  it('stays ordered when the clock goes backwards', async () => {
    const { files, store } = setup(1000);
    files.files.set(name(9000), JSON.stringify(memento));

    await store.save({ ...memento, createdAtMs: 3 });

    expect([...files.files.keys()]).toEqual([name(9001)]);
    expect((await store.load())?.createdAtMs).toBe(3);
  });

  it('leaves a file it cannot delete, and removes it at the next save', async () => {
    const { files, clock, store } = setup(1000);
    await store.save(memento);
    files.undeletable.add(name(1000));
    clock.advanceMs(1000);
    await expect(store.save({ ...memento, createdAtMs: 2 })).resolves.toBeUndefined();
    expect(files.files.has(name(1000))).toBe(true);

    files.undeletable.clear();
    clock.advanceMs(1000);
    await store.save({ ...memento, createdAtMs: 3 });

    expect([...files.files.keys()]).toEqual([name(3000)]);
    expect((await store.load())?.createdAtMs).toBe(3);
  });

  it('loads the newest file when several are left over', async () => {
    const { files, store } = setup();
    files.files.set(name(1), JSON.stringify({ ...memento, createdAtMs: 1 }));
    files.files.set(name(3), JSON.stringify({ ...memento, createdAtMs: 3 }));
    files.files.set(name(2), JSON.stringify({ ...memento, createdAtMs: 2 }));

    expect((await store.load())?.createdAtMs).toBe(3);
  });

  it('falls back to an older file when the newest was cut short by a crash', async () => {
    const { files, store } = setup();
    files.files.set(name(1), JSON.stringify({ ...memento, createdAtMs: 1 }));
    files.files.set(name(2), '{"version":1,"inst');

    expect((await store.load())?.createdAtMs).toBe(1);
    expect(files.files.has(name(2))).toBe(true);
  });

  it('then cleans up the damaged file at the next save', async () => {
    const { files, store } = setup(10);
    files.files.set(name(1), JSON.stringify(memento));
    files.files.set(name(2), '{"cut');

    await store.save({ ...memento, createdAtMs: 8 });

    expect([...files.files.keys()]).toEqual([name(10)]);
  });

  it('rejects when files exist but none is valid, and leaves them alone', async () => {
    const { files, store } = setup();
    files.files.set(name(1), JSON.stringify({ version: 2 }));
    files.files.set(name(2), 'garbage');

    await expect(store.load()).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });

    expect(files.files.size).toBe(2);
  });

  it('removes a file that fails to write completely, and keeps the previous snapshot', async () => {
    const { files, clock, store } = setup(1000);
    await store.save(memento);
    clock.advanceMs(1000);
    files.failNext.add('writeText');

    await expect(store.save({ ...memento, createdAtMs: 9 })).rejects.toThrow('writeText failed');

    expect([...files.files.keys()]).toEqual([name(1000)]);
    await expect(store.load()).resolves.toEqual(memento);
  });

  it('ignores files that are not its own', async () => {
    const { files, store } = setup(1000);
    files.files.set(`${directory}/other.000000000000001.json`, 'x');
    files.files.set(`${directory}/mappings.1.json`, 'x');
    files.files.set(`${directory}/notes.txt`, 'x');

    await store.save(memento);
    await store.clear();

    expect([...files.files.keys()].sort()).toEqual([
      `${directory}/mappings.1.json`,
      `${directory}/notes.txt`,
      `${directory}/other.000000000000001.json`,
    ]);
  });

  it('uses the base name, so two stores can share a directory', async () => {
    const files = new FakeFileApi();
    const clock = new FakeClock(1000);
    const one = new JsonFileMementoStore({ directory, baseName: 'one', files, clock });
    const two = new JsonFileMementoStore({ directory, baseName: 'two', files, clock });

    await one.save({ ...memento, createdAtMs: 1 });
    await two.save({ ...memento, createdAtMs: 2 });

    expect((await one.load())?.createdAtMs).toBe(1);
    expect((await two.load())?.createdAtMs).toBe(2);
  });

  it('passes a read or list failure through', async () => {
    const { files, store } = setup();
    files.failNext.add('list');
    await expect(store.load()).rejects.toThrow('list failed');

    files.files.set(name(1), JSON.stringify(memento));
    files.failNext.add('readText');
    await expect(store.load()).rejects.toThrow('readText failed');
  });

  it('removes every snapshot on clear', async () => {
    const { files, store } = setup();
    files.files.set(name(1), 'a');
    files.files.set(name(2), 'b');

    await store.clear();

    expect(files.files.size).toBe(0);
    await expect(store.clear()).resolves.toBeUndefined();
  });
});
