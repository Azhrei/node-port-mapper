import type { NatProtocol } from '../types/mapping.js';
import type { Clock } from '../time/clock.js';
import type { DiagnosticsCollector } from './collector.js';
import type { DeviceIdentity } from './identity.js';
import { Redactor, type AddressKind, type RedactionSummary } from './redaction.js';
import type { TraceEntry } from './trace-entry.js';

export type RedactionMode = 'pseudonymize' | 'none';

/** How one protocol did when probed. */
export interface ProtocolOutcome {
  readonly natProtocol: NatProtocol;
  readonly answered: boolean;
  /** Time to the answer, or to the end of the wait. */
  readonly elapsedMs?: number;
  /** Set when the probe failed for a reason other than silence. */
  readonly error?: { readonly code: string; readonly message: string };
}

/** The result of asking an outside service whether a mapped port can be reached. */
export interface ReachabilityResult {
  readonly service: string;
  readonly checkedAtMs: number;
  readonly protocol: 'TCP' | 'UDP';
  readonly externalPort: number;
  /** `not-checked` is used for UDP, which the services cannot test. */
  readonly outcome: 'reachable' | 'unreachable' | 'not-checked' | 'error';
  /** The address the service saw the request come from. A difference from the external address of the gateway is a finding. */
  readonly seenAddress?: string;
  readonly detail?: string;
}

/** What was learned about one gateway. */
export interface GatewayDiagnosis {
  readonly gatewayAddress: string;
  readonly interfaceAddress: string;
  readonly interfaceName?: string;
  readonly protocols: readonly ProtocolOutcome[];
  readonly identity?: DeviceIdentity;
  readonly externalAddress?: string;
  readonly externalKind?: AddressKind;
  /** Plain statements about what the findings suggest, such as a second NAT. */
  readonly hints: readonly string[];
  readonly reachability?: ReachabilityResult;
}

export interface DiagnosticReport {
  readonly version: 1;
  readonly createdAtMs: number;
  readonly library: { readonly name: string; readonly version: string };
  readonly runtime: { readonly node: string; readonly platform: string; readonly arch: string };
  readonly redaction: { readonly mode: RedactionMode } & Partial<RedactionSummary>;
  readonly gateways: readonly GatewayDiagnosis[];
  readonly entries: readonly TraceEntry[];
  /** Entries the buffer dropped before this report. */
  readonly dropped: number;
  readonly limits: { readonly maxEntries: number; readonly maxBytes: number };
}

export interface BuildReportOptions {
  readonly collector: DiagnosticsCollector;
  readonly clock: Clock;
  readonly gateways?: readonly GatewayDiagnosis[];
  /** Defaults to `pseudonymize`. `none` keeps real addresses and identifiers. */
  readonly redaction?: RedactionMode;
  /** The version of this library, which the caller knows from its own package. */
  readonly libraryVersion?: string;
  readonly runtime?: DiagnosticReport['runtime'];
}

function defaultRuntime(): DiagnosticReport['runtime'] {
  return { node: process.version, platform: process.platform, arch: process.arch };
}

function redactDiagnosis(redactor: Redactor, diagnosis: GatewayDiagnosis): GatewayDiagnosis {
  return {
    ...diagnosis,
    gatewayAddress: redactor.address(diagnosis.gatewayAddress),
    interfaceAddress: redactor.address(diagnosis.interfaceAddress),
    ...(diagnosis.identity === undefined
      ? {}
      : { identity: redactor.identity(diagnosis.identity) }),
    ...(diagnosis.externalAddress === undefined
      ? {}
      : { externalAddress: redactor.address(diagnosis.externalAddress) }),
    hints: diagnosis.hints.map((hint) => redactor.text(hint)),
    protocols: diagnosis.protocols.map((outcome) =>
      outcome.error === undefined
        ? outcome
        : {
            ...outcome,
            error: { ...outcome.error, message: redactor.text(outcome.error.message) },
          },
    ),
    ...(diagnosis.reachability === undefined
      ? {}
      : {
          reachability: {
            ...diagnosis.reachability,
            ...(diagnosis.reachability.detail === undefined
              ? {}
              : { detail: redactor.text(diagnosis.reachability.detail) }),
            ...(diagnosis.reachability.seenAddress === undefined
              ? {}
              : { seenAddress: redactor.address(diagnosis.reachability.seenAddress) }),
          },
        }),
  };
}

function redactionOf(
  report: DiagnosticReport,
  gateways: readonly GatewayDiagnosis[],
  entries: readonly TraceEntry[],
): DiagnosticReport {
  const redactor = new Redactor();
  for (const gateway of gateways) {
    if (gateway.identity !== undefined) redactor.learnIdentity(gateway.identity);
  }
  const redactedEntries = redactor.entries(entries);
  const redactedGateways = gateways.map((gateway) => redactDiagnosis(redactor, gateway));
  return {
    ...report,
    redaction: { mode: 'pseudonymize', ...redactor.summary() },
    gateways: redactedGateways,
    entries: redactedEntries,
  };
}

/**
 * Redacts a report that holds real values, for sharing. A report that is already
 * pseudonymized is returned as it is, since the real values are gone.
 */
export function redactReport(report: DiagnosticReport): DiagnosticReport {
  return report.redaction.mode === 'pseudonymize'
    ? report
    : redactionOf(report, report.gateways, report.entries);
}

/** Snapshots the collector into a report, redacted by default. The collector is not changed. */
export function buildReport(options: BuildReportOptions): DiagnosticReport {
  const mode = options.redaction ?? 'pseudonymize';
  const { entries, dropped } = options.collector.snapshot();
  const limits = options.collector.limits;
  const gateways = (options.gateways ?? []).map((gateway) => {
    const found = gateway.reachability ?? options.collector.reachabilityOf(gateway.gatewayAddress);
    return found === undefined ? gateway : { ...gateway, reachability: found };
  });
  const report: DiagnosticReport = {
    version: 1,
    createdAtMs: options.clock.nowMs(),
    library: { name: '@azhrei/node-port-mapper', version: options.libraryVersion ?? 'unknown' },
    runtime: options.runtime ?? defaultRuntime(),
    redaction: { mode: 'none' },
    gateways,
    entries,
    dropped,
    limits: { maxEntries: limits.maxEntries, maxBytes: limits.maxBytes },
  };
  return mode === 'none' ? report : redactionOf(report, gateways, entries);
}

function clock(ms: number): string {
  return new Date(ms).toISOString();
}

const C_ESCAPES: Readonly<Record<number, string>> = {
  0x00: '\\0',
  0x07: '\\a',
  0x08: '\\b',
  0x09: '\\t',
  0x0a: '\\n',
  0x0b: '\\v',
  0x0c: '\\f',
  0x0d: '\\r',
  0x1b: '\\e',
  0x5c: '\\\\',
  0x22: '\\"',
};

/**
 * Shows datagram bytes for a person. When every byte is ASCII the result is quoted text with
 * C style escapes for control codes (`\n`, `\r`, `\t`, and `\xNN` for the rest). Anything else
 * stays hex. Pure.
 */
export function renderBytes(hex: string): string {
  const bytes = Buffer.from(hex, 'hex');
  if (bytes.length === 0 || bytes.some((byte) => byte > 0x7f)) {
    return hex;
  }
  let out = '';
  for (const byte of bytes) {
    const escape = C_ESCAPES[byte];
    if (escape !== undefined) {
      out += escape;
    } else if (byte < 0x20 || byte === 0x7f) {
      out += `\\x${byte.toString(16).padStart(2, '0')}`;
    } else {
      out += String.fromCharCode(byte);
    }
  }
  return `"${out}"`;
}

function entryLine(entry: TraceEntry, startMs: number): string {
  const at = `+${String(entry.atMs - startMs).padStart(6)}ms`;
  const who = entry.gateway === undefined ? '' : ` [${entry.gateway}]`;
  switch (entry.kind) {
    case 'udp-open':
      return `${at}${who} udp open #${String(entry.socket)} on ${entry.localAddress}`;
    case 'udp-close':
      return `${at}${who} udp close #${String(entry.socket)}`;
    case 'udp-send':
    case 'udp-receive': {
      const arrow = entry.kind === 'udp-send' ? 'to' : 'from';
      const bytes = entry.hexOmitted === true ? '(bytes omitted)' : renderBytes(entry.bytesHex);
      const cut = entry.truncated ? ' (cut)' : '';
      return `${at}${who} udp ${entry.kind === 'udp-send' ? 'send' : 'recv'} #${String(entry.socket)} ${arrow} ${entry.address}:${String(entry.port)} ${String(entry.byteLength)}B ${bytes}${cut}`;
    }
    case 'http-request':
      return `${at}${who} http ${entry.method} ${entry.url}${entry.body === undefined ? '' : `\n${entry.body}`}`;
    case 'http-response':
      return `${at}${who} http ${String(entry.status)} ${entry.url} in ${String(entry.elapsedMs)}ms${entry.body === '' ? '' : `\n${entry.body}`}`;
    case 'http-error':
      return `${at}${who} http error ${entry.code} ${entry.url}: ${entry.message}`;
    case 'note':
      return `${at}${who} ${entry.source}: ${entry.message}${entry.data === undefined ? '' : ` ${JSON.stringify(entry.data)}`}`;
  }
}

/** The report as readable text, for a person to paste into an issue. Pure. */
export function formatReport(report: DiagnosticReport): string {
  const lines: string[] = [
    `${report.library.name} ${report.library.version} diagnostic report`,
    `created ${clock(report.createdAtMs)} on node ${report.runtime.node} ${report.runtime.platform}/${report.runtime.arch}`,
    `redaction: ${report.redaction.mode}`,
  ];
  for (const gateway of report.gateways) {
    lines.push('', `gateway ${gateway.gatewayAddress} via ${gateway.interfaceAddress}`);
    for (const outcome of gateway.protocols) {
      const status = outcome.answered
        ? 'answered'
        : outcome.error === undefined
          ? 'no answer'
          : `failed ${outcome.error.code}`;
      const time = outcome.elapsedMs === undefined ? '' : ` in ${String(outcome.elapsedMs)}ms`;
      lines.push(`  ${outcome.natProtocol}: ${status}${time}`);
    }
    if (gateway.identity !== undefined) {
      lines.push(`  identity: ${JSON.stringify(gateway.identity)}`);
    }
    if (gateway.externalAddress !== undefined) {
      lines.push(
        `  external address: ${gateway.externalAddress} (${gateway.externalKind ?? 'unknown'})`,
      );
    }
    for (const hint of gateway.hints) lines.push(`  hint: ${hint}`);
    if (gateway.reachability !== undefined) {
      const r = gateway.reachability;
      lines.push(
        `  reachability (${r.service}): ${r.protocol} ${String(r.externalPort)} ${r.outcome}${r.detail === undefined ? '' : ` ${r.detail}`}`,
      );
    }
  }
  const start = report.entries[0]?.atMs ?? report.createdAtMs;
  lines.push(
    '',
    `trace (${String(report.entries.length)} entries, ${String(report.dropped)} dropped)`,
  );
  for (const entry of report.entries) lines.push(entryLine(entry, start));
  return `${lines.join('\n')}\n`;
}
