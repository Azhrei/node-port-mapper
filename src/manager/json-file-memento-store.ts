import { constants } from 'node:fs';
import { open, readFile, rename, rm } from 'node:fs/promises';
import { PortMappingError, PortMappingErrorCode } from '../errors/port-mapping-error.js';
import type { MappingMemento } from './memento.js';
import { parseMemento } from './memento.js';
import type { MementoStore } from './memento-store.js';

/** The few file operations the file store needs, injected so tests need no disk. */
export interface FileApi {
  /** Resolves `undefined` when the file does not exist. */
  readText(path: string): Promise<string | undefined>;
  /** Replaces the file and flushes it to disk before resolving. */
  writeText(path: string, data: string): Promise<void>;
  /** Moves `from` over `to`, replacing it. */
  rename(from: string, to: string): Promise<void>;
  /** Deletes the file. A missing file is not an error. */
  remove(path: string): Promise<void>;
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === 'ENOENT';
}

/** `FileApi` over `node:fs/promises`. */
export const nodeFileApi: FileApi = {
  async readText(path) {
    try {
      return await readFile(path, 'utf8');
    } catch (error) {
      if (isMissing(error)) {
        return undefined;
      }
      throw error;
    }
  },
  async writeText(path, data) {
    const handle = await open(
      path,
      constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC,
      0o600,
    );
    try {
      await handle.writeFile(data, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
  },
  rename,
  async remove(path) {
    await rm(path, { force: true });
  },
};

export interface JsonFileMementoStoreOptions {
  readonly path: string;
  /** Defaults to `nodeFileApi`. */
  readonly files?: FileApi;
}

/**
 * Keeps the snapshot as JSON in one file. A save writes a temporary file beside it and then
 * renames it into place, so a crash mid-write leaves the previous snapshot intact.
 */
export class JsonFileMementoStore implements MementoStore {
  private readonly path: string;
  private readonly temporaryPath: string;
  private readonly files: FileApi;

  constructor(options: JsonFileMementoStoreOptions) {
    if (options.path.length === 0) {
      throw new PortMappingError(PortMappingErrorCode.INVALID_ARGUMENT, 'path must not be empty');
    }
    this.path = options.path;
    this.temporaryPath = `${options.path}.tmp`;
    this.files = options.files ?? nodeFileApi;
  }

  /**
   * A missing file means no snapshot. A file that is not valid JSON or fails `parseMemento`
   * rejects with `INVALID_ARGUMENT` and is left on disk.
   */
  async load(): Promise<MappingMemento | undefined> {
    const raw = await this.files.readText(this.path);
    if (raw === undefined) {
      return undefined;
    }
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch (error) {
      throw new PortMappingError(
        PortMappingErrorCode.INVALID_ARGUMENT,
        `invalid memento: ${this.path} is not valid JSON`,
        { cause: error },
      );
    }
    return parseMemento(value);
  }

  async save(memento: MappingMemento): Promise<void> {
    try {
      await this.files.writeText(this.temporaryPath, JSON.stringify(memento));
      await this.files.rename(this.temporaryPath, this.path);
    } catch (error) {
      await this.files.remove(this.temporaryPath).catch(() => undefined);
      throw error;
    }
  }

  async clear(): Promise<void> {
    await this.files.remove(this.path);
    await this.files.remove(this.temporaryPath);
  }
}
