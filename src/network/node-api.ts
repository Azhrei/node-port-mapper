import { createSocket, type Socket } from 'node:dgram';
import { request, type ClientRequest, type IncomingMessage, type RequestOptions } from 'node:http';

/**
 * The small part of `node:dgram` and `node:http` that the transport uses. Injected so the
 * translation logic can be tested with fakes. The default is the real Node modules.
 */
export interface NodeNetworkApi {
  createSocket(type: 'udp4' | 'udp6'): Socket;
  request(
    url: URL,
    options: RequestOptions,
    onResponse: (response: IncomingMessage) => void,
  ): ClientRequest;
}

export const nodeNetworkApi: NodeNetworkApi = {
  createSocket: (type) => createSocket(type),
  request: (url, options, onResponse) => request(url, options, onResponse),
};
