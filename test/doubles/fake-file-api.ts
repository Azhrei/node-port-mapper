import type { FileApi } from '../../src/manager/json-file-memento-store.js';

/** An in-memory file system. Operations are recorded, and any of them can be made to fail. */
export class FakeFileApi implements FileApi {
  readonly files = new Map<string, string>();
  readonly operations: string[] = [];
  /** Operation names (`readText`, `writeText`, `rename`, `remove`) that should fail once. */
  readonly failNext = new Set<'readText' | 'writeText' | 'rename' | 'remove'>();

  readText(path: string): Promise<string | undefined> {
    this.operations.push(`readText ${path}`);
    return this.guarded('readText', () => this.files.get(path));
  }

  writeText(path: string, data: string): Promise<void> {
    this.operations.push(`writeText ${path}`);
    return this.guarded('writeText', () => {
      this.files.set(path, data);
    });
  }

  rename(from: string, to: string): Promise<void> {
    this.operations.push(`rename ${from} ${to}`);
    return this.guarded('rename', () => {
      const data = this.files.get(from);
      if (data === undefined) {
        throw new Error(`ENOENT ${from}`);
      }
      this.files.set(to, data);
      this.files.delete(from);
    });
  }

  remove(path: string): Promise<void> {
    this.operations.push(`remove ${path}`);
    return this.guarded('remove', () => {
      this.files.delete(path);
    });
  }

  private guarded<T>(
    name: 'readText' | 'writeText' | 'rename' | 'remove',
    body: () => T,
  ): Promise<T> {
    if (this.failNext.delete(name)) {
      return Promise.reject(new Error(`${name} failed`));
    }
    return Promise.resolve(body());
  }
}
