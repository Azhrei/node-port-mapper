import type { RemoteInfo, Socket } from 'node:dgram';
import { isIPv4, isIPv6 } from 'node:net';
import { PortMappingError, PortMappingErrorCode } from '../errors/port-mapping-error.js';
import type { NodeNetworkApi } from './node-api.js';
import type { UdpMessage, UdpSocket, UdpSocketOptions } from './transport.js';

function networkError(message: string, cause: unknown): PortMappingError {
  return new PortMappingError(PortMappingErrorCode.NETWORK_ERROR, message, { cause });
}

function closeQuietly(socket: Socket): void {
  try {
    socket.close();
  } catch {
    // Closing a socket that never opened or already closed throws. There is nothing to do.
  }
}

/** A bound `node:dgram` socket behind the `UdpSocket` contract. */
export class NodeUdpSocket implements UdpSocket {
  private readonly listeners = new Set<(message: UdpMessage) => void>();
  private failure: Error | undefined;
  private closed = false;

  private constructor(private readonly socket: Socket) {
    // This listener stays for the life of the socket. Without one, a late `error` event
    // would be thrown as an uncaught exception and crash the process.
    socket.on('error', (error: Error) => {
      this.failure = error;
    });
    socket.on('message', (data: Uint8Array, remote: RemoteInfo) => {
      this.deliver({ data: Uint8Array.from(data), address: remote.address, port: remote.port });
    });
  }

  /** Binds a new socket. Resolves once it is listening. */
  static async open(api: NodeNetworkApi, options: UdpSocketOptions): Promise<NodeUdpSocket> {
    const type = isIPv6(options.localAddress)
      ? 'udp6'
      : isIPv4(options.localAddress)
        ? 'udp4'
        : undefined;
    if (type === undefined) {
      throw new PortMappingError(
        PortMappingErrorCode.INVALID_ARGUMENT,
        `localAddress must be an IP address, got ${options.localAddress}`,
      );
    }

    const ttl = options.multicastTtl;
    if (ttl !== undefined && (!Number.isInteger(ttl) || ttl < 1 || ttl > 255)) {
      throw new PortMappingError(
        PortMappingErrorCode.INVALID_ARGUMENT,
        `multicastTtl must be an integer from 1 to 255, got ${String(ttl)}`,
      );
    }

    let socket: Socket;
    try {
      socket = api.createSocket(type);
    } catch (error) {
      throw networkError('could not create a UDP socket', error);
    }

    return new Promise<NodeUdpSocket>((resolve, reject) => {
      const onError = (error: Error): void => {
        socket.removeListener('listening', onListening);
        // Keep a listener so a second error cannot crash the process.
        socket.on('error', () => undefined);
        closeQuietly(socket);
        reject(networkError(`could not bind a UDP socket to ${options.localAddress}`, error));
      };
      const onListening = (): void => {
        socket.removeListener('error', onError);
        if (ttl !== undefined) {
          try {
            socket.setMulticastInterface(options.localAddress);
            socket.setMulticastTTL(ttl);
          } catch (error) {
            onError(error instanceof Error ? error : new Error(String(error)));
            return;
          }
        }
        resolve(new NodeUdpSocket(socket));
      };
      socket.once('error', onError);
      socket.once('listening', onListening);
      try {
        socket.bind(options.localPort ?? 0, options.localAddress);
      } catch (error) {
        onError(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  send(data: Uint8Array, port: number, address: string): Promise<void> {
    if (this.closed) {
      return Promise.reject(networkError('the UDP socket is closed', undefined));
    }
    if (this.failure !== undefined) {
      return Promise.reject(networkError('the UDP socket has failed', this.failure));
    }
    return new Promise<void>((resolve, reject) => {
      try {
        this.socket.send(data, port, address, (error) => {
          if (error === null) {
            resolve();
          } else {
            reject(networkError(`could not send a datagram to ${address}:${String(port)}`, error));
          }
        });
      } catch (error) {
        reject(networkError(`could not send a datagram to ${address}:${String(port)}`, error));
      }
    });
  }

  onMessage(listener: (message: UdpMessage) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.listeners.clear();
    this.socket.removeAllListeners('message');
    closeQuietly(this.socket);
  }

  private deliver(message: UdpMessage): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(message);
      } catch {
        // One failing listener must not stop the others or break the socket.
      }
    }
  }
}
