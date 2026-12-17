// Public entry point for @azhrei/node-port-mapper.
// Everything a consumer needs is exported from here. See design/ for the planned components.

export type { GatewayTarget } from './types/gateway.js';
export type {
  MappingRequest,
  NatProtocol,
  PortMapping,
  TransportProtocol,
} from './types/mapping.js';
export type { MappingIdParts } from './types/mapping-id.js';
export { createMappingId } from './types/mapping-id.js';
export { validateMappingRequest } from './types/validation.js';

export type { PortMappingErrorOptions } from './errors/port-mapping-error.js';
export { PortMappingError, PortMappingErrorCode } from './errors/port-mapping-error.js';

export type {
  HttpRequest,
  HttpResponse,
  NetworkTransport,
  UdpMessage,
  UdpSocket,
  UdpSocketOptions,
} from './network/transport.js';

export type { NodeNetworkTransportOptions } from './network/node-transport.js';
export { NodeNetworkTransport } from './network/node-transport.js';

export type { CallOptions, ProtocolClient } from './protocols/protocol-client.js';

export type { RetryPolicy } from './network/udp-exchange.js';

export type { Clock } from './time/clock.js';
export { systemClock } from './time/clock.js';
export type { Scheduler } from './time/scheduler.js';
export { systemScheduler } from './time/scheduler.js';

export type { NatPmpClientOptions } from './protocols/nat-pmp/nat-pmp-client.js';
export { NatPmpClient } from './protocols/nat-pmp/nat-pmp-client.js';
export type { EpochObservation } from './protocols/nat-pmp/gateway-reset.js';
export { detectGatewayReset, epochObservationOf } from './protocols/nat-pmp/gateway-reset.js';

export type { RandomSource } from './random/random-source.js';
export { systemRandomSource } from './random/random-source.js';

export type { PcpClientOptions } from './protocols/pcp/pcp-client.js';
export { PcpClient } from './protocols/pcp/pcp-client.js';
export { detectPcpServerReset } from './protocols/pcp/server-reset.js';

export type { UpnpClientOptions } from './protocols/upnp/upnp-client.js';
export { UpnpClient } from './protocols/upnp/upnp-client.js';
export { UpnpFamilyClient } from './protocols/upnp/upnp-family-client.js';
export type {
  FirewallStatus,
  UpnpPinholeClientOptions,
} from './protocols/upnp/upnp-pinhole-client.js';
export { UpnpPinholeClient } from './protocols/upnp/upnp-pinhole-client.js';

export type {
  DiagnosticReason,
  PortManagerEvent,
  PortManagerOptions,
  RecoveryOutcome,
  RecoveryPolicy,
  RecoveryReport,
  RecoveryResult,
  StartOptions,
  StartResult,
  StopOptions,
} from './manager/port-manager.js';
export { PortManager } from './manager/port-manager.js';
export type { DefaultClientDependencies } from './manager/default-clients.js';
export { createDefaultClients } from './manager/default-clients.js';
export type { GatewayLocator } from './manager/gateway-locator.js';
export { StaticGatewayLocator } from './manager/gateway-locator.js';
export type { CommandRunner, RunOptions } from './gateway/command-runner.js';
export { nodeCommandRunner } from './gateway/command-runner.js';
export type { InterfaceAddress, InterfaceMap, InterfaceTable } from './gateway/interface-table.js';
export { nodeInterfaceTable } from './gateway/interface-table.js';
export type { OsGatewayLocatorOptions } from './gateway/os-gateway-locator.js';
export { OsGatewayLocator } from './gateway/os-gateway-locator.js';
export type { RouteCandidate } from './gateway/route-parsers.js';
export type { MappingMemento } from './manager/memento.js';
export { parseMemento } from './manager/memento.js';
export type { MementoStore } from './manager/memento-store.js';
export { InMemoryMementoStore } from './manager/memento-store.js';
export type { FileApi, JsonFileMementoStoreOptions } from './manager/json-file-memento-store.js';
export { JsonFileMementoStore, nodeFileApi } from './manager/json-file-memento-store.js';

export type { DeviceIdentity } from './diagnostics/identity.js';
export { identityFromDescription } from './diagnostics/identity.js';
export type {
  DiagnosticNotes,
  DiagnosticSink,
  TraceEntry,
  TraceInput,
  TraceRecorder,
} from './diagnostics/trace-entry.js';
export type { BufferLimits } from './diagnostics/ring-buffer-sink.js';
export { DEFAULT_BUFFER_LIMITS, RingBufferSink } from './diagnostics/ring-buffer-sink.js';
export type { DiagnosticsCollectorOptions, ScopedDiagnostics } from './diagnostics/collector.js';
export { DiagnosticsCollector } from './diagnostics/collector.js';
export type { TracingTransportOptions } from './diagnostics/tracing-transport.js';
export { TracingTransport } from './diagnostics/tracing-transport.js';
export type { AddressKind, RedactionSummary } from './diagnostics/redaction.js';
export { Redactor, classifyAddress } from './diagnostics/redaction.js';
export type {
  BuildReportOptions,
  DiagnosticReport,
  GatewayDiagnosis,
  ProtocolOutcome,
  ReachabilityResult,
  RedactionMode,
} from './diagnostics/report.js';
export { buildReport, formatReport, redactReport, renderBytes } from './diagnostics/report.js';
export type { FileSinkOptions, RetentionLimits } from './diagnostics/file-sink.js';
export { FileSink, gatewayKey } from './diagnostics/file-sink.js';
export type { DiagnosticsConfig, ReachabilityServiceConfig } from './diagnostics/config.js';
export {
  DEFAULT_DIAGNOSTICS_CONFIG,
  loadDiagnosticsConfig,
  parseDiagnosticsConfig,
} from './diagnostics/config.js';
export type {
  ClientDependencies,
  DiagnoseOptions,
  DiagnoseResult,
} from './diagnostics/diagnose.js';
export { diagnose, hintsFor } from './diagnostics/diagnose.js';
export type { DiscoveredDevice, ScanOptions } from './diagnostics/scan.js';
export { searchUpnpDevices } from './diagnostics/scan.js';
export type {
  EchoIpReachabilityOptions,
  ReachabilityChecker,
  ReachabilityRequest,
  TcpListener,
  TcpListenerFactory,
} from './diagnostics/reachability.js';
export { EchoIpReachabilityChecker, nodeTcpListenerFactory } from './diagnostics/reachability.js';
export type { CreateDiagnosticsOptions } from './diagnostics/create-diagnostics.js';
export { createDiagnostics } from './diagnostics/create-diagnostics.js';
