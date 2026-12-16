import type { DiagnosticSink, TraceEntry } from './trace-entry.js';

export interface BufferLimits {
  /** The ring drops its oldest entries beyond this many. */
  readonly maxEntries: number;
  /** The ring drops its oldest entries beyond this approximate size. */
  readonly maxBytes: number;
  /** Datagrams and bodies longer than this are cut when recorded. */
  readonly maxBodyBytes: number;
  /** The most entries that are never dropped. */
  readonly maxPinned: number;
}

export const DEFAULT_BUFFER_LIMITS: BufferLimits = {
  maxEntries: 512,
  maxBytes: 1_048_576,
  maxBodyBytes: 16_384,
  maxPinned: 64,
};

/** Approximate memory an entry takes, close enough to bound the buffer. */
function sizeOf(entry: TraceEntry): number {
  return JSON.stringify(entry).length;
}

/**
 * A bounded in-memory sink. It keeps the newest entries and drops the oldest first. Pinned
 * entries are kept apart and are never dropped, so what happened once at the start of a
 * session survives a long run of renewals.
 */
export class RingBufferSink implements DiagnosticSink {
  private ring: { readonly entry: TraceEntry; readonly size: number }[] = [];
  private ringBytes = 0;
  private readonly pinned: TraceEntry[] = [];
  private droppedCount = 0;

  constructor(
    private readonly limits: Pick<BufferLimits, 'maxEntries' | 'maxBytes' | 'maxPinned'>,
  ) {}

  record(entry: TraceEntry): void {
    const size = sizeOf(entry);
    this.ring.push({ entry, size });
    this.ringBytes += size;
    while (
      this.ring.length > 0 &&
      (this.ring.length > this.limits.maxEntries || this.ringBytes > this.limits.maxBytes)
    ) {
      const oldest = this.ring.shift();
      if (oldest !== undefined) {
        this.ringBytes -= oldest.size;
        this.droppedCount += 1;
      }
    }
  }

  /** Keeps the entry for good. Returns false, and records it in the ring, when the pinned set is full. */
  pin(entry: TraceEntry): boolean {
    if (this.pinned.length >= this.limits.maxPinned) {
      this.record(entry);
      return false;
    }
    this.pinned.push(entry);
    return true;
  }

  /** Every entry still held, in the order recorded, and how many were dropped. */
  snapshot(): { readonly entries: readonly TraceEntry[]; readonly dropped: number } {
    const entries = [...this.pinned, ...this.ring.map((item) => item.entry)].sort(
      (a, b) => a.seq - b.seq,
    );
    return { entries, dropped: this.droppedCount };
  }
}
