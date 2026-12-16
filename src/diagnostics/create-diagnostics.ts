import type { NetworkTransport } from '../network/transport.js';
import type { Clock } from '../time/clock.js';
import { DiagnosticsCollector } from './collector.js';
import type { DiagnosticsConfig } from './config.js';
import type { DiagnosticSink } from './trace-entry.js';
import { TracingTransport } from './tracing-transport.js';
import type { BufferLimits } from './ring-buffer-sink.js';

export interface CreateDiagnosticsOptions {
  readonly transport: NetworkTransport;
  readonly clock: Clock;
  /** Buffer limits, for example from `parseDiagnosticsConfig(...).buffer`. */
  readonly buffer?: Partial<BufferLimits>;
  /** Or pass the whole configuration, which supplies the buffer limits. */
  readonly config?: Pick<DiagnosticsConfig, 'buffer'>;
  /** More places to send every entry, for example a `FileSink`. */
  readonly sinks?: readonly DiagnosticSink[];
}

/**
 * Makes a collector and wraps the transport so it records into it. Give the wrapped transport
 * and the collector to `PortManager` (`transport` and `diagnostics`).
 */
export function createDiagnostics(options: CreateDiagnosticsOptions): {
  readonly collector: DiagnosticsCollector;
  readonly transport: NetworkTransport;
} {
  const buffer = { ...options.config?.buffer, ...options.buffer };
  const collector = new DiagnosticsCollector({
    clock: options.clock,
    buffer,
    ...(options.sinks === undefined ? {} : { sinks: options.sinks }),
  });
  const transport = new TracingTransport(options.transport, collector, {
    clock: options.clock,
    maxBodyBytes: collector.limits.maxBodyBytes,
  });
  return { collector, transport };
}
