import type {
  HttpRequest,
  HttpResponse,
  NetworkTransport,
  UdpSocket,
  UdpSocketOptions,
} from '../../src/network/transport.js';
import { FakeUdpSocket, type SentDatagram } from './fake-udp-socket.js';

/** A transport that hands out fake sockets and replays scripted HTTP responses in order. */
export class FakeNetworkTransport implements NetworkTransport {
  readonly sockets: FakeUdpSocket[] = [];
  readonly socketOptions: UdpSocketOptions[] = [];
  readonly httpRequests: HttpRequest[] = [];
  /** Installed as `onSend` on every socket opened afterwards. Use it to script a gateway. */
  onUdpSend: ((datagram: SentDatagram, socket: FakeUdpSocket) => void) | undefined;
  /**
   * Answers every HTTP request when set, ahead of the queue. Return `undefined` to fall
   * through to the queue.
   */
  httpHandler: ((request: HttpRequest) => HttpResponse | Error | undefined) | undefined;
  private openFailure: Error | undefined;
  private readonly httpScript: (HttpResponse | Error)[] = [];

  /** Queues the next HTTP outcome. An `Error` makes the request reject. */
  queueHttpResponse(response: HttpResponse | Error): void {
    this.httpScript.push(response);
  }

  /** Makes the next `openUdpSocket` call reject with this error. */
  failNextOpen(error: Error): void {
    this.openFailure = error;
  }

  openUdpSocket(options: UdpSocketOptions): Promise<UdpSocket> {
    if (this.openFailure !== undefined) {
      const error = this.openFailure;
      this.openFailure = undefined;
      return Promise.reject(error);
    }
    const socket = new FakeUdpSocket();
    socket.onSend = this.onUdpSend;
    this.socketOptions.push(options);
    this.sockets.push(socket);
    return Promise.resolve(socket);
  }

  httpRequest(request: HttpRequest): Promise<HttpResponse> {
    this.httpRequests.push(request);
    const next = this.httpHandler?.(request) ?? this.httpScript.shift();
    if (next === undefined) {
      return Promise.reject(
        new Error(`no scripted HTTP response for ${request.method} ${request.url}`),
      );
    }
    return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
  }
}
