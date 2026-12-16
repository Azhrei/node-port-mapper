import { constants } from 'node:fs';
import { appendFile, mkdir, open, readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { PortMappingError, PortMappingErrorCode } from '../errors/port-mapping-error.js';
import { systemClock, type Clock } from '../time/clock.js';
import type { MappingMemento } from './memento.js';
import { parseMemento } from './memento.js';
import type { MementoStore } from './memento-store.js';

/** The few file operations the file store needs, injected so tests need no disk. */
export interface FileApi {
  /** Resolves `undefined` when the file does not exist. */
  readText(path: string): Promise<string | undefined>;
  /** Creates or replaces the file and flushes it to disk before resolving. */
  writeText(path: string, data: string): Promise<void>;
  /** Adds text to the end of the file, creating it when missing. */
  appendText(path: string, data: string): Promise<void>;
  /** Deletes the file. A missing file is not an error. */
  remove(path: string): Promise<void>;
  /** The names (not paths) of the files in a directory. A missing directory has none. */
  list(directory: string): Promise<readonly string[]>;
  /** Creates the directory and any missing parents. An existing directory is not an error. */
  makeDirectory(directory: string): Promise<void>;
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
  async appendText(path, data) {
    await appendFile(path, data, { encoding: 'utf8', mode: 0o600 });
  },
  async remove(path) {
    await rm(path, { force: true });
  },
  async list(directory) {
    try {
      return await readdir(directory);
    } catch (error) {
      if (isMissing(error)) {
        return [];
      }
      throw error;
    }
  },
  async makeDirectory(directory) {
    await mkdir(directory, { recursive: true });
  },
};

export interface JsonFileMementoStoreOptions {
  /** Where the snapshot files live. Created on the first save. */
  readonly directory: string;
  /** Start of every file name, letters, digits, `_` and `-`. Defaults to `mappings`. */
  readonly baseName?: string;
  /** Defaults to `nodeFileApi`. */
  readonly files?: FileApi;
  /** Source of the time in file names. Defaults to `systemClock`. */
  readonly clock?: Clock;
}

const STAMP_DIGITS = 15;

/**
 * Keeps snapshots as JSON files named `<baseName>.<timestamp>.json`, where the timestamp is a
 * zero-padded count of milliseconds. A save writes a new file, and only once that has been
 * flushed does it delete the older ones. Nothing is ever renamed or overwritten, so a crash
 * mid-write cannot damage the previous snapshot, and no platform has to replace an open file.
 *
 * A save whose clock reads earlier than an existing file still gets a later timestamp, so the
 * newest file is always the latest save. A file that cannot be deleted is removed by a later
 * save. `load` uses the newest file that parses, and falls back to an older one when the newest
 * is damaged (for example cut short by a crash).
 */
export class JsonFileMementoStore implements MementoStore {
  private readonly directory: string;
  private readonly files: FileApi;
  private readonly clock: Clock;
  private readonly pattern: RegExp;
  private readonly prefix: string;

  constructor(options: JsonFileMementoStoreOptions) {
    if (options.directory.length === 0) {
      throw new PortMappingError(
        PortMappingErrorCode.INVALID_ARGUMENT,
        'directory must not be empty',
      );
    }
    const baseName = options.baseName ?? 'mappings';
    if (!/^[A-Za-z0-9_-]+$/.test(baseName)) {
      throw new PortMappingError(
        PortMappingErrorCode.INVALID_ARGUMENT,
        'baseName may only contain letters, digits, underscore, and hyphen',
      );
    }
    this.directory = options.directory;
    this.files = options.files ?? nodeFileApi;
    this.clock = options.clock ?? systemClock;
    this.prefix = baseName;
    this.pattern = new RegExp(`^${baseName}\\.(\\d{${String(STAMP_DIGITS)}})\\.json$`);
  }

  /** Snapshot files in the directory, newest first. */
  private async snapshots(): Promise<{ name: string; stamp: number }[]> {
    const found: { name: string; stamp: number }[] = [];
    for (const name of await this.files.list(this.directory)) {
      const stamp = this.pattern.exec(name)?.[1];
      if (stamp !== undefined) {
        found.push({ name, stamp: Number(stamp) });
      }
    }
    return found.sort((a, b) => b.stamp - a.stamp);
  }

  /**
   * Resolves the newest snapshot that parses, or `undefined` when there are no files. When
   * files exist but none parses, rejects with the error for the newest one. Files that fail
   * are left in place.
   */
  async load(): Promise<MappingMemento | undefined> {
    const snapshots = await this.snapshots();
    let firstFailure: Error | undefined;
    for (const { name } of snapshots) {
      try {
        return await this.read(join(this.directory, name));
      } catch (error) {
        firstFailure ??= error instanceof Error ? error : new Error(String(error));
      }
    }
    if (firstFailure !== undefined) {
      throw firstFailure;
    }
    return undefined;
  }

  private async read(path: string): Promise<MappingMemento> {
    const raw = await this.files.readText(path);
    if (raw === undefined) {
      throw new PortMappingError(
        PortMappingErrorCode.INVALID_ARGUMENT,
        `invalid memento: ${path} vanished`,
      );
    }
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch (error) {
      throw new PortMappingError(
        PortMappingErrorCode.INVALID_ARGUMENT,
        `invalid memento: ${path} is not valid JSON`,
        { cause: error },
      );
    }
    return parseMemento(value);
  }

  async save(memento: MappingMemento): Promise<void> {
    await this.files.makeDirectory(this.directory);
    const existing = await this.snapshots();
    const newest = existing[0]?.stamp ?? 0;
    const stamp = Math.max(Math.floor(this.clock.nowMs()), newest + 1);
    const name = `${this.prefix}.${String(stamp).padStart(STAMP_DIGITS, '0')}.json`;
    const path = join(this.directory, name);
    try {
      await this.files.writeText(path, JSON.stringify(memento));
    } catch (error) {
      await this.files.remove(path).catch(() => undefined);
      throw error;
    }
    // The new file is safely on disk, so the older ones are no longer needed. A failure here
    // is harmless: the next save finds them again.
    for (const old of existing) {
      await this.files.remove(join(this.directory, old.name)).catch(() => undefined);
    }
  }

  async clear(): Promise<void> {
    for (const { name } of await this.snapshots()) {
      await this.files.remove(join(this.directory, name));
    }
  }
}
