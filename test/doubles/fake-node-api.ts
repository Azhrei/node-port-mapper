import type { Socket } from 'node:dgram';
import { EventEmitter } from 'node:events';
import type { ClientRequest, IncomingMessage, RequestOptions } from 'node:http';
import type { NodeNetworkApi } from '../../src/network/node-api.js';

export interface SentPacket {
  readonly data: Uint8Array;
  readonly port: number;
  readonly address: string;
}

/** Stands in for a `node:dgram` socket. Events fire on a microtask, like the real thing. */
export class FakeDgramSocket extends EventEmitter {
  bound: { port: number; address: string } | undefined;
  readonly sent: SentPacket[] = [];
  closeCalls = 0;
  /** Make `bind` fail with this error. */
  bindError: Error | undefined;
  /** Make the send callback report this error. */
  sendError: Error | undefined;
  /** Make `send` throw synchronously, like an invalid port does. */
  sendThrows: Error | undefined;
  /** Make `bind` throw synchronously. */
  bindThrows: Error | undefined;
  /** Make `setMulticastInterface` throw. */
  multicastThrows: Error | undefined;
  multicastInterface: string | undefined;
  multicastTtl: number | undefined;

  setMulticastInterface(address: string): void {
    if (this.multicastThrows !== undefined) {
      throw this.multicastThrows;
    }
    this.multicastInterface = address;
  }

  setMulticastTTL(ttl: number): void {
    this.multicastTtl = ttl;
  }

  bind(port: number, address: string): void {
    if (this.bindThrows !== undefined) {
      throw this.bindThrows;
    }
    queueMicrotask(() => {
      if (this.bindError !== undefined) {
        this.emit('error', this.bindError);
      } else {
        this.bound = { port, address };
        this.emit('listening');
      }
    });
  }

  send(
    data: Uint8Array,
    port: number,
    address: string,
    callback: (error: Error | null) => void,
  ): void {
    if (this.sendThrows !== undefined) {
      throw this.sendThrows;
    }
    this.sent.push({ data: data.slice(), port, address });
    queueMicrotask(() => {
      callback(this.sendError ?? null);
    });
  }

  close(): void {
    this.closeCalls += 1;
    if (this.closeCalls > 1) {
      throw new Error('Not running');
    }
  }

  /** Delivers an inbound datagram. A Buffer is handed over, because Node reuses buffers. */
  deliver(data: Uint8Array, address: string, port: number): void {
    this.emit('message', Buffer.from(data), {
      address,
      port,
      family: 'IPv4',
      size: data.length,
    });
  }
}

export class FakeClientRequest extends EventEmitter {
  written: Buffer | undefined;
  ended = false;
  destroyed = false;

  end(chunk?: Buffer): void {
    this.ended = true;
    this.written = chunk;
  }

  destroy(): void {
    this.destroyed = true;
    // The real request emits an error when destroyed before it finishes.
    queueMicrotask(() => {
      this.emit('error', new Error('socket hang up'));
    });
  }
}

export interface ResponseScript {
  readonly status?: number;
  readonly headers?: Record<string, string | string[]>;
  readonly chunks?: readonly (string | Buffer)[];
  /** Skip `end`, to simulate a response that never finishes. */
  readonly leaveOpen?: boolean;
}

export interface RecordedRequest {
  readonly url: URL;
  readonly options: RequestOptions;
  readonly request: FakeClientRequest;
  readonly onResponse: (response: IncomingMessage) => void;
}

/** A fake for `node:dgram` and `node:http` that records what the transport does with them. */
export class FakeNodeApi implements NodeNetworkApi {
  readonly sockets: FakeDgramSocket[] = [];
  readonly socketTypes: string[] = [];
  readonly requests: RecordedRequest[] = [];
  /** Runs on each new socket before it is returned. Use it to script failures. */
  onCreateSocket: ((socket: FakeDgramSocket) => void) | undefined;
  /** Makes `createSocket` throw. */
  createSocketThrows: Error | undefined;
  /** Makes `request` throw, like an invalid header does. */
  requestThrows: Error | undefined;

  createSocket(type: 'udp4' | 'udp6'): Socket {
    if (this.createSocketThrows !== undefined) {
      throw this.createSocketThrows;
    }
    const socket = new FakeDgramSocket();
    this.socketTypes.push(type);
    this.sockets.push(socket);
    this.onCreateSocket?.(socket);
    return socket as unknown as Socket;
  }

  request(
    url: URL,
    options: RequestOptions,
    onResponse: (response: IncomingMessage) => void,
  ): ClientRequest {
    if (this.requestThrows !== undefined) {
      throw this.requestThrows;
    }
    const request = new FakeClientRequest();
    this.requests.push({ url, options, request, onResponse });
    return request as unknown as ClientRequest;
  }

  /** Plays a response for the request at `index`. */
  respond(index: number, script: ResponseScript = {}): FakeIncomingMessage {
    const recorded = this.requests[index];
    if (recorded === undefined) {
      throw new Error(`no request at index ${String(index)}`);
    }
    const response = new FakeIncomingMessage(script.status ?? 200, script.headers ?? {});
    recorded.onResponse(response as unknown as IncomingMessage);
    for (const chunk of script.chunks ?? []) {
      response.emit('data', typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
    }
    if (script.leaveOpen !== true) {
      response.emit('end');
      response.emit('close');
    }
    return response;
  }
}

export class FakeIncomingMessage extends EventEmitter {
  constructor(
    readonly statusCode: number,
    readonly headers: Record<string, string | string[]>,
  ) {
    super();
  }
}
