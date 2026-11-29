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
