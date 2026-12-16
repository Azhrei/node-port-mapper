import type { DeviceIdentity } from './identity.js';

interface EntryBase {
  /** Position in the order entries were recorded. Wall time can step, this cannot. */
  readonly seq: number;
  /** Wall clock time from the injected clock. */
  readonly atMs: number;
  /** The gateway this entry is about, as the target names it. */
  readonly gateway?: string;
}

/** One recorded event. See `design/diagnostics.md`. */
export type TraceEntry = EntryBase &
  (
    | {
        readonly kind: 'udp-open';
        readonly socket: number;
        readonly localAddress: string;
        readonly multicastTtl?: number;
      }
    | {
        readonly kind: 'udp-send' | 'udp-receive';
        readonly socket: number;
        readonly address: string;
        readonly port: number;
        /** The datagram in hex, cut at the configured limit. */
        readonly bytesHex: string;
        readonly byteLength: number;
        readonly truncated: boolean;
        /** Set by redaction when the bytes could not be redacted safely and were left out. */
        readonly hexOmitted?: boolean;
      }
    | { readonly kind: 'udp-close'; readonly socket: number }
    | {
        readonly kind: 'http-request';
        readonly method: string;
        readonly url: string;
        readonly zoneId?: string;
        readonly localAddress?: string;
        readonly headers: Readonly<Record<string, string>>;
        readonly body?: string;
        readonly truncated: boolean;
      }
    | {
        readonly kind: 'http-response';
        readonly url: string;
        readonly status: number;
        readonly headers: Readonly<Record<string, string>>;
        readonly body: string;
        readonly truncated: boolean;
        readonly elapsedMs: number;
      }
    | {
        readonly kind: 'http-error';
        readonly url: string;
        readonly code: string;
        readonly message: string;
        readonly elapsedMs: number;
      }
    | {
        readonly kind: 'note';
        readonly source: string;
        readonly message: string;
        readonly data?: Readonly<Record<string, unknown>>;
      }
  );

type WithoutStamp<T> = T extends unknown ? Omit<T, 'seq' | 'atMs'> : never;

/** What a recorder is given. The collector adds `seq` and `atMs`. */
export type TraceInput = WithoutStamp<TraceEntry>;

/** Anything entries can be written to. */
export interface DiagnosticSink {
  record(entry: TraceEntry): void;
}

/** Where `TracingTransport` sends what it sees. */
export interface TraceRecorder {
  record(input: TraceInput): void;
}

/**
 * What protocol clients and the manager use to explain their decisions. Always optional: code
 * that is given no notes behaves exactly the same.
 */
export interface DiagnosticNotes {
  note(source: string, message: string, data?: Readonly<Record<string, unknown>>): void;
  identity(gatewayAddress: string, identity: DeviceIdentity): void;
}
