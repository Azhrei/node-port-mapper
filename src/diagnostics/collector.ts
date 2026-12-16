import type { Clock } from '../time/clock.js';
import type { DeviceIdentity } from './identity.js';
import type { ReachabilityResult } from './report.js';
import { DEFAULT_BUFFER_LIMITS, RingBufferSink, type BufferLimits } from './ring-buffer-sink.js';
import type {
  DiagnosticNotes,
  DiagnosticSink,
  TraceEntry,
  TraceInput,
  TraceRecorder,
} from './trace-entry.js';

/** How many entries of each gateway are pinned, enough for the first search and description. */
const PINNED_PER_GATEWAY = 8;

export interface DiagnosticsCollectorOptions {
  readonly clock: Clock;
  readonly buffer?: Partial<BufferLimits>;
  /** More places to send every entry, for example a `FileSink`. */
  readonly sinks?: readonly DiagnosticSink[];
}

/** A recorder and note taker that stamps every entry with one gateway. */
export type ScopedDiagnostics = TraceRecorder & DiagnosticNotes;

/**
 * Collects trace entries and notes into a bounded buffer, and remembers what each gateway
 * identified itself as. Create one, give `TracingTransport` and the clients their parts, and
 * ask for a report when something goes wrong.
 */
export class DiagnosticsCollector implements TraceRecorder, DiagnosticNotes {
  readonly limits: BufferLimits;
  private readonly clock: Clock;
  private readonly ring: RingBufferSink;
  private readonly sinks: readonly DiagnosticSink[];
  private readonly identities = new Map<string, DeviceIdentity>();
  private readonly reachabilities = new Map<string, ReachabilityResult>();
  private readonly pinnedCount = new Map<string, number>();
  private seq = 0;
  private currentGateway: string | undefined;

  constructor(options: DiagnosticsCollectorOptions) {
    this.limits = { ...DEFAULT_BUFFER_LIMITS, ...options.buffer };
    this.clock = options.clock;
    this.ring = new RingBufferSink(this.limits);
    this.sinks = options.sinks ?? [];
  }

  /** Entries recorded without a gateway are attributed to this one. */
  setGateway(gatewayAddress: string | undefined): void {
    this.currentGateway = gatewayAddress;
  }

  record(input: TraceInput): void {
    this.add(input, false);
  }

  note(source: string, message: string, data?: Readonly<Record<string, unknown>>): void {
    this.record({ kind: 'note', source, message, ...(data === undefined ? {} : { data }) });
  }

  identity(gatewayAddress: string, identity: DeviceIdentity): void {
    this.identities.set(gatewayAddress, identity);
    this.add(
      {
        kind: 'note',
        source: 'identity',
        message: 'the gateway identified itself',
        gateway: gatewayAddress,
        data: { ...identity },
      },
      true,
    );
  }

  /** A view that attributes everything it records to `gatewayAddress`. */
  scoped(gatewayAddress: string): ScopedDiagnostics {
    return {
      record: (input) => {
        this.add({ ...input, gateway: input.gateway ?? gatewayAddress }, false);
      },
      note: (source, message, data) => {
        this.add(
          {
            kind: 'note',
            source,
            message,
            gateway: gatewayAddress,
            ...(data === undefined ? {} : { data }),
          },
          false,
        );
      },
      identity: (address, identity) => {
        this.identity(address, identity);
      },
    };
  }

  /** Keeps the result of a reachability check, and records it in the trace. */
  setReachability(gatewayAddress: string, result: ReachabilityResult): void {
    this.reachabilities.set(gatewayAddress, result);
    this.add(
      {
        kind: 'note',
        source: 'reachability',
        message: `${result.service} says ${result.protocol} port ${String(result.externalPort)} is ${result.outcome}`,
        gateway: gatewayAddress,
        data: { ...result },
      },
      false,
    );
  }

  reachabilityOf(gatewayAddress: string): ReachabilityResult | undefined {
    return this.reachabilities.get(gatewayAddress);
  }

  /** What each gateway said it is. */
  identityOf(gatewayAddress: string): DeviceIdentity | undefined {
    return this.identities.get(gatewayAddress);
  }

  /** Every entry still held, in order, and how many the buffer dropped. */
  snapshot(): { readonly entries: readonly TraceEntry[]; readonly dropped: number } {
    return this.ring.snapshot();
  }

  private add(input: TraceInput, forcePin: boolean): void {
    const gateway = input.gateway ?? this.currentGateway;
    const entry = {
      ...input,
      ...(gateway === undefined ? {} : { gateway }),
      seq: this.seq,
      atMs: this.clock.nowMs(),
    } as TraceEntry;
    this.seq += 1;

    let pin = forcePin;
    if (!pin && gateway !== undefined) {
      const count = this.pinnedCount.get(gateway) ?? 0;
      if (count < PINNED_PER_GATEWAY) {
        this.pinnedCount.set(gateway, count + 1);
        pin = true;
      }
    }
    if (pin) {
      this.ring.pin(entry);
    } else {
      this.ring.record(entry);
    }
    for (const sink of this.sinks) {
      try {
        sink.record(entry);
      } catch {
        // A failing extra sink must never disturb the protocol code that is being traced.
      }
    }
  }
}
