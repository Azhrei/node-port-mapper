import { dirname, basename } from 'node:path';
import type { FileApi } from '../../src/manager/json-file-memento-store.js';

type Operation = 'readText' | 'writeText' | 'appendText' | 'remove' | 'list' | 'makeDirectory';

/** An in-memory file system. Operations are recorded, and any of them can be made to fail. */
export class FakeFileApi implements FileApi {
  readonly files = new Map<string, string>();
  readonly directories = new Set<string>();
  readonly operations: string[] = [];
  /** Operations that should fail once, whichever path they are for. */
  readonly failNext = new Set<Operation>();
  /** Paths whose removal always fails, like a file another program holds open. */
  readonly undeletable = new Set<string>();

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

  appendText(path: string, data: string): Promise<void> {
    this.operations.push(`appendText ${path}`);
    return this.guarded('appendText', () => {
      this.files.set(path, (this.files.get(path) ?? '') + data);
    });
  }

  remove(path: string): Promise<void> {
    this.operations.push(`remove ${path}`);
    if (this.undeletable.has(path)) {
      return Promise.reject(new Error(`EPERM ${path}`));
    }
    return this.guarded('remove', () => {
      this.files.delete(path);
    });
  }

  list(directory: string): Promise<readonly string[]> {
    this.operations.push(`list ${directory}`);
    return this.guarded('list', () =>
      [...this.files.keys()]
        .filter((path) => dirname(path) === directory)
        .map((path) => basename(path)),
    );
  }

  makeDirectory(directory: string): Promise<void> {
    this.operations.push(`makeDirectory ${directory}`);
    return this.guarded('makeDirectory', () => {
      this.directories.add(directory);
    });
  }

  private guarded<T>(name: Operation, body: () => T): Promise<T> {
    if (this.failNext.delete(name)) {
      return Promise.reject(new Error(`${name} failed`));
    }
    return Promise.resolve(body());
  }
}
