export interface NetworkTransport {
  sendUdp(buffer: Buffer, port: number, address: string): Promise<void>;
  onUdpMessage(callback: (msg: Buffer, rinfo: { address: string; port: number }) => void): void;
  sendHttp(url: string, options: RequestInit): Promise<Response>;
  close(): void;
}
