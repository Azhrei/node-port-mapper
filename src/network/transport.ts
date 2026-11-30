export interface UdpMessage {
  readonly data: Uint8Array;
  /** Source address of the datagram. */
  readonly address: string;
  /** Source port of the datagram. */
  readonly port: number;
}

export interface UdpSocketOptions {
  /** Bind to this interface address. */
  readonly localAddress: string;
  /** Omitted means an ephemeral port. */
  readonly localPort?: number;
  /**
   * Allows sending multicast datagrams from this socket, out of the interface it is bound to,
   * with this time to live (1 to 255). No group is joined. Omitted means no multicast sending.
   */
  readonly multicastTtl?: number;
}

/** A bound UDP socket. Whoever opened it must close it. */
export interface UdpSocket {
  send(data: Uint8Array, port: number, address: string): Promise<void>;
  /** Returns a function that removes the listener. */
  onMessage(listener: (message: UdpMessage) => void): () => void;
  close(): void;
}

export interface HttpRequest {
  readonly method: 'GET' | 'POST';
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
  /** Source interface address, for multihomed hosts. */
  readonly localAddress?: string;
  /**
   * Zone (scope) of a link local IPv6 host such as `eth0` in `fe80::1%eth0`. URLs cannot carry
   * a zone, so it travels here and the transport applies it to the host it connects to.
   */
  readonly zoneId?: string;
  readonly signal?: AbortSignal;
  /** Limit for the whole request including the body. The transport supplies a default. */
  readonly timeoutMs?: number;
}

export interface HttpResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

/** All network I/O a protocol client may perform. Injected so tests can fake it. */
export interface NetworkTransport {
  openUdpSocket(options: UdpSocketOptions): Promise<UdpSocket>;
  httpRequest(request: HttpRequest): Promise<HttpResponse>;
}
