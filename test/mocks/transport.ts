import { NetworkTransport } from '../../src/network/transport';

export class MockNetworkTransport implements NetworkTransport {
  public sentPackets: Buffer[] = [];
  public mockResponseHandler?: (buffer: Buffer, address: string) => void;

  async sendUdp(buffer: Buffer, port: number, address: string): Promise<void> {
    this.sentPackets.push(buffer);
    if (this.mockResponseHandler) {
      this.mockResponseHandler(buffer, address);
    }
  }

  onUdpMessage(callback: (msg: Buffer, rinfo: { address: string; port: number }) => void): void {
    // Hook for mock responses
  }

  async sendHttp(url: string, options: RequestInit): Promise<Response> {
    return new Response(JSON.stringify({ status: 'mocked' }));
  }

  close(): void {}
}
