import { PortMappingError, PortMappingErrorCode } from '../../src/errors/port-mapping-error.js';
import type { UdpMessage, UdpSocket } from '../../src/network/transport.js';

export interface SentDatagram {
  readonly data: Uint8Array;
  readonly port: number;
  readonly address: string;
}

/** A UDP socket that records what is sent and lets a test push inbound messages. */
export class FakeUdpSocket implements UdpSocket {
  readonly sent: SentDatagram[] = [];
  closed = false;
  /** Called synchronously after each send is recorded. Use it to script a gateway. */
  onSend: ((datagram: SentDatagram, socket: FakeUdpSocket) => void) | undefined;
  private readonly listeners = new Set<(message: UdpMessage) => void>();

  get listenerCount(): number {
    return this.listeners.size;
  }

  send(data: Uint8Array, port: number, address: string): Promise<void> {
    if (this.closed) {
      return Promise.reject(
        new PortMappingError(PortMappingErrorCode.NETWORK_ERROR, 'send on a closed socket'),
      );
    }
    const datagram: SentDatagram = { data: data.slice(), port, address };
    this.sent.push(datagram);
    this.onSend?.(datagram, this);
    return Promise.resolve();
  }

  onMessage(listener: (message: UdpMessage) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  close(): void {
    this.closed = true;
    this.listeners.clear();
  }

  /** Delivers a message to every listener, as if it arrived from the network. */
  receive(message: UdpMessage): void {
    for (const listener of [...this.listeners]) {
      listener(message);
    }
  }
}
