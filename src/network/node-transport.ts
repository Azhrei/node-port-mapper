import { PortMappingError, PortMappingErrorCode } from '../errors/port-mapping-error.js';
import { systemScheduler, type Scheduler } from '../time/scheduler.js';
import { sendHttpRequest } from './node-http.js';
import { nodeNetworkApi, type NodeNetworkApi } from './node-api.js';
import { NodeUdpSocket } from './node-udp-socket.js';
import type {
  HttpRequest,
  HttpResponse,
  NetworkTransport,
  UdpSocket,
  UdpSocketOptions,
} from './transport.js';

const DEFAULT_HTTP_TIMEOUT_MS = 10_000;

export interface NodeNetworkTransportOptions {
  /** Replaces `node:dgram` and `node:http`. For tests. */
  readonly api?: NodeNetworkApi;
  /** Replaces the timer used for HTTP timeouts. For tests. */
  readonly scheduler?: Scheduler;
  /** Used when a request has no `timeoutMs`. Defaults to 10000. */
  readonly httpTimeoutMs?: number;
}

/** The real `NetworkTransport`, built on `node:dgram` and `node:http`. */
export class NodeNetworkTransport implements NetworkTransport {
  private readonly api: NodeNetworkApi;
  private readonly scheduler: Scheduler;
  private readonly httpTimeoutMs: number;

  constructor(options: NodeNetworkTransportOptions = {}) {
    this.api = options.api ?? nodeNetworkApi;
    this.scheduler = options.scheduler ?? systemScheduler;
    this.httpTimeoutMs = options.httpTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
    if (!Number.isFinite(this.httpTimeoutMs) || this.httpTimeoutMs <= 0) {
      throw new PortMappingError(
        PortMappingErrorCode.INVALID_ARGUMENT,
        `httpTimeoutMs must be a positive number, got ${String(this.httpTimeoutMs)}`,
      );
    }
  }

  openUdpSocket(options: UdpSocketOptions): Promise<UdpSocket> {
    return NodeUdpSocket.open(this.api, options);
  }

  httpRequest(request: HttpRequest): Promise<HttpResponse> {
    return sendHttpRequest(this.api, this.scheduler, request, this.httpTimeoutMs);
  }
}
