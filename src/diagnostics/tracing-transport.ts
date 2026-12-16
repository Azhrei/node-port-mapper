import { toHex } from '../random/random-source.js';
import type { Clock } from '../time/clock.js';
import type {
  HttpRequest,
  HttpResponse,
  NetworkTransport,
  UdpSocket,
  UdpSocketOptions,
} from '../network/transport.js';
import { DEFAULT_BUFFER_LIMITS } from './ring-buffer-sink.js';
import type { TraceRecorder } from './trace-entry.js';

export interface TracingTransportOptions {
  readonly clock: Clock;
  /** Datagrams and bodies longer than this many bytes are cut. Defaults to 16 KiB. */
  readonly maxBodyBytes?: number;
}

function errorCode(error: unknown): string {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = error.code;
    if (typeof code === 'string') {
      return code;
    }
  }
  return error instanceof Error ? error.name : 'Error';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Wraps a transport and records every datagram and HTTP exchange that crosses it. It changes
 * nothing about what is sent, received, or thrown.
 */
export class TracingTransport implements NetworkTransport {
  private readonly clock: Clock;
  private readonly maxBodyBytes: number;
  private nextSocket = 1;

  constructor(
    private readonly inner: NetworkTransport,
    private readonly recorder: TraceRecorder,
    options: TracingTransportOptions,
  ) {
    this.clock = options.clock;
    this.maxBodyBytes = options.maxBodyBytes ?? DEFAULT_BUFFER_LIMITS.maxBodyBytes;
  }

  async openUdpSocket(options: UdpSocketOptions): Promise<UdpSocket> {
    const id = this.nextSocket;
    this.nextSocket += 1;
    let socket: UdpSocket;
    try {
      socket = await this.inner.openUdpSocket(options);
    } catch (error) {
      this.recorder.record({
        kind: 'note',
        source: 'transport',
        message: 'a UDP socket could not be opened',
        data: { socket: id, localAddress: options.localAddress, error: errorMessage(error) },
      });
      throw error;
    }
    this.recorder.record({
      kind: 'udp-open',
      socket: id,
      localAddress: options.localAddress,
      ...(options.multicastTtl === undefined ? {} : { multicastTtl: options.multicastTtl }),
    });

    let closed = false;
    return {
      send: async (data, port, address) => {
        this.recorder.record({ kind: 'udp-send', socket: id, address, port, ...this.hex(data) });
        try {
          await socket.send(data, port, address);
        } catch (error) {
          this.recorder.record({
            kind: 'note',
            source: 'transport',
            message: 'a datagram could not be sent',
            data: { socket: id, address, port, error: errorMessage(error) },
          });
          throw error;
        }
      },
      onMessage: (listener) =>
        socket.onMessage((message) => {
          this.recorder.record({
            kind: 'udp-receive',
            socket: id,
            address: message.address,
            port: message.port,
            ...this.hex(message.data),
          });
          listener(message);
        }),
      close: () => {
        if (!closed) {
          closed = true;
          this.recorder.record({ kind: 'udp-close', socket: id });
        }
        socket.close();
      },
    };
  }

  async httpRequest(request: HttpRequest): Promise<HttpResponse> {
    const startedMs = this.clock.nowMs();
    const body = request.body === undefined ? undefined : this.cut(request.body);
    this.recorder.record({
      kind: 'http-request',
      method: request.method,
      url: request.url,
      ...(request.zoneId === undefined ? {} : { zoneId: request.zoneId }),
      ...(request.localAddress === undefined ? {} : { localAddress: request.localAddress }),
      headers: { ...request.headers },
      ...(body === undefined ? {} : { body: body.text }),
      truncated: body?.truncated ?? false,
    });
    try {
      const response = await this.inner.httpRequest(request);
      const cut = this.cut(response.body);
      this.recorder.record({
        kind: 'http-response',
        url: request.url,
        status: response.status,
        headers: { ...response.headers },
        body: cut.text,
        truncated: cut.truncated,
        elapsedMs: this.clock.nowMs() - startedMs,
      });
      return response;
    } catch (error) {
      this.recorder.record({
        kind: 'http-error',
        url: request.url,
        code: errorCode(error),
        message: errorMessage(error),
        elapsedMs: this.clock.nowMs() - startedMs,
      });
      throw error;
    }
  }

  private hex(data: Uint8Array): { bytesHex: string; byteLength: number; truncated: boolean } {
    const truncated = data.length > this.maxBodyBytes;
    return {
      bytesHex: toHex(truncated ? data.subarray(0, this.maxBodyBytes) : data),
      byteLength: data.length,
      truncated,
    };
  }

  private cut(text: string): { text: string; truncated: boolean } {
    return text.length > this.maxBodyBytes
      ? { text: text.slice(0, this.maxBodyBytes), truncated: true }
      : { text, truncated: false };
  }
}
