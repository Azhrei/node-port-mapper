import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { AsyncQueue } from '../manager/async-queue.js';
import type { FileApi } from '../manager/json-file-memento-store.js';
import type { Clock } from '../time/clock.js';
import type { DiagnosticSink, TraceEntry } from './trace-entry.js';

export interface RetentionLimits {
  /** Files older than this many days are deleted. Age is the creation stamp in the name. */
  readonly maxAgeDays: number;
  /** Each gateway keeps at most this many files, the newest. */
  readonly maxFilesPerGateway: number;
  /** At most this many gateways keep files. The one written longest ago loses all of them. */
  readonly maxGateways: number;
}

export interface FileSinkOptions {
  readonly files: FileApi;
  readonly clock: Clock;
  readonly directory: string;
  readonly baseName: string;
  /** A new file starts when the next line would take the current one past this size. */
  readonly maxFileBytes: number;
  /** A new file starts when the current one is this old. */
  readonly maxFileAgeHours: number;
  readonly retention: RetentionLimits;
  /** Told about a write or prune that failed. The sink keeps going. */
  readonly onError?: (error: Error) => void;
}

const STAMP_DIGITS = 15;
const UNASSIGNED = 'unassigned';
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

interface Active {
  path: string;
  bytes: number;
  createdMs: number;
}

interface Found {
  readonly name: string;
  readonly key: string;
  readonly stamp: number;
}

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

/** A short stable name for a gateway that does not reveal its address. */
export function gatewayKey(address: string | undefined): string {
  if (address === undefined) {
    return UNASSIGNED;
  }
  return createHash('sha256').update(address).digest('hex').slice(0, 8);
}

/**
 * Writes every entry as a JSON line, with one set of rotating files per gateway. A file is
 * never replaced or renamed: rotation starts a new file with a later stamp in its name, and
 * retention deletes the old ones. See `design/diagnostics.md`.
 *
 * Lines hold the entries as recorded. The files stay on the machine, so the application
 * decides what to do with them. Reports built from the collector are redacted.
 */
export class FileSink implements DiagnosticSink {
  private readonly queue = new AsyncQueue();
  private readonly active = new Map<string, Active>();
  private readonly newest = new Map<string, number>();
  private readonly pattern: RegExp;
  private directoryReady = false;

  constructor(private readonly options: FileSinkOptions) {
    const positive = (value: number, name: string): void => {
      if (!Number.isFinite(value) || value <= 0) {
        throw new RangeError(`${name} must be a positive number, got ${String(value)}`);
      }
    };
    if (options.directory.length === 0 || options.baseName.length === 0) {
      throw new RangeError('directory and baseName must not be empty');
    }
    positive(options.maxFileBytes, 'maxFileBytes');
    positive(options.maxFileAgeHours, 'maxFileAgeHours');
    positive(options.retention.maxAgeDays, 'retention.maxAgeDays');
    positive(options.retention.maxFilesPerGateway, 'retention.maxFilesPerGateway');
    positive(options.retention.maxGateways, 'retention.maxGateways');
    const escaped = options.baseName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    this.pattern = new RegExp(
      `^${escaped}\\.([0-9a-z]+)\\.(\\d{${String(STAMP_DIGITS)}})\\.jsonl$`,
    );
  }

  record(entry: TraceEntry): void {
    const key = gatewayKey(entry.gateway);
    const line = `${JSON.stringify(entry)}\n`;
    void this.queue
      .run(() => this.write(key, line))
      .catch((error: unknown) => {
        this.options.onError?.(toError(error));
      });
  }

  /** Resolves once everything recorded so far has been written. */
  flush(): Promise<void> {
    return this.queue.idle();
  }

  private async write(key: string, line: string): Promise<void> {
    const { files, clock } = this.options;
    const now = clock.nowMs();
    const size = Buffer.byteLength(line, 'utf8');
    let active = this.active.get(key);
    const full =
      active !== undefined &&
      active.bytes > 0 &&
      (active.bytes + size > this.options.maxFileBytes ||
        now - active.createdMs >= this.options.maxFileAgeHours * HOUR_MS);
    if (active === undefined || full) {
      active = await this.start(key, now);
      this.active.set(key, active);
      await files.appendText(active.path, line);
      active.bytes += size;
      await this.prune(active.path);
      return;
    }
    await files.appendText(active.path, line);
    active.bytes += size;
  }

  private async start(key: string, now: number): Promise<Active> {
    const { files, directory, baseName } = this.options;
    if (!this.directoryReady) {
      await files.makeDirectory(directory);
      this.directoryReady = true;
    }
    if (!this.newest.has(key)) {
      const existing = (await this.found()).filter((file) => file.key === key);
      this.newest.set(key, Math.max(0, ...existing.map((file) => file.stamp)));
    }
    const stamp = Math.max(now, (this.newest.get(key) ?? 0) + 1);
    this.newest.set(key, stamp);
    const name = `${baseName}.${key}.${String(stamp).padStart(STAMP_DIGITS, '0')}.jsonl`;
    return { path: join(directory, name), bytes: 0, createdMs: now };
  }

  private async found(): Promise<Found[]> {
    const names = await this.options.files.list(this.options.directory);
    const out: Found[] = [];
    for (const name of names) {
      const match = this.pattern.exec(name);
      if (match?.[1] !== undefined && match[2] !== undefined) {
        out.push({ name, key: match[1], stamp: Number(match[2]) });
      }
    }
    return out;
  }

  /** Applies the three retention rules. The file just started is never deleted. */
  private async prune(currentPath: string): Promise<void> {
    const { files, directory, retention, clock } = this.options;
    const all = await this.found();
    const doomed = new Set<string>();
    const cutoff = clock.nowMs() - retention.maxAgeDays * DAY_MS;
    const byKey = new Map<string, Found[]>();
    for (const file of all) {
      if (file.stamp < cutoff) {
        doomed.add(file.name);
      }
      byKey.set(file.key, [...(byKey.get(file.key) ?? []), file]);
    }
    for (const group of byKey.values()) {
      group.sort((a, b) => b.stamp - a.stamp);
      for (const file of group.slice(retention.maxFilesPerGateway)) {
        doomed.add(file.name);
      }
    }
    const ranked = [...byKey.entries()]
      .filter(([key]) => key !== UNASSIGNED)
      .map(([key, group]) => ({ key, newest: Math.max(...group.map((file) => file.stamp)) }))
      .sort((a, b) => b.newest - a.newest);
    for (const { key } of ranked.slice(retention.maxGateways)) {
      for (const file of byKey.get(key) ?? []) {
        doomed.add(file.name);
      }
    }
    for (const name of doomed) {
      const path = join(directory, name);
      if (path === currentPath) {
        continue;
      }
      try {
        await files.remove(path);
        for (const [key, active] of this.active) {
          if (active.path === path) {
            this.active.delete(key);
          }
        }
      } catch (error) {
        this.options.onError?.(toError(error));
      }
    }
  }
}
