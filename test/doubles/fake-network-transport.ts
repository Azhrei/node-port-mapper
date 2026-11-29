import type {
  HttpRequest,
  HttpResponse,
  NetworkTransport,
  UdpSocket,
  UdpSocketOptions,
} from '../../src/network/transport.js';
import { FakeUdpSocket } from './fake-udp-socket.js';

/** A transport that hands out fake sockets and replays scripted HTTP responses in order. */
export class FakeNetworkTransport implements NetworkTransport {
  readonly sockets: FakeUdpSocket[] = [];
  readonly socketOptions: UdpSocketOptions[] = [];
  readonly httpRequests: HttpRequest[] = [];
  private readonly httpScript: (HttpResponse | Error)[] = [];

  /** Queues the next HTTP outcome. An `Error` makes the request reject. */
  queueHttpResponse(response: HttpResponse | Error): void {
    this.httpScript.push(response);
  }

  openUdpSocket(options: UdpSocketOptions): Promise<UdpSocket> {
    const socket = new FakeUdpSocket();
    this.socketOptions.push(options);
    this.sockets.push(socket);
    return Promise.resolve(socket);
  }

  httpRequest(request: HttpRequest): Promise<HttpResponse> {
    this.httpRequests.push(request);
    const next = this.httpScript.shift();
    if (next === undefined) {
      return Promise.reject(
        new Error(`no scripted HTTP response for ${request.method} ${request.url}`),
      );
    }
    return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
  }
}
