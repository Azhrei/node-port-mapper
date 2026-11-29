import { createSocket, type Socket } from 'node:dgram';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  InMemoryMementoStore,
  NatPmpClient,
  NodeNetworkTransport,
  PortManager,
  StaticGatewayLocator,
  type PortManagerEvent,
  PcpClient,
  systemClock,
  systemRandomSource,
  systemScheduler,
  UpnpClient,
  type UdpMessage,
} from '../src/index.js';
import { FakeClock } from './doubles/fake-clock.js';
import { mapReply, publicAddressReply } from './doubles/nat-pmp-packets.js';
import { announceReply, mapReply as pcpMapReply, mapped } from './doubles/pcp-packets.js';
import { WAN_IP_2, igd2Description, searchResponse, soapOk } from './doubles/upnp-fixtures.js';

// These tests use real sockets, but only on 127.0.0.1, so they need no external network.

const LOOPBACK = '127.0.0.1';
const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

async function startUdpServer(
  onDatagram: (data: Buffer, reply: (bytes: Uint8Array) => void) => void,
): Promise<number> {
  const server: Socket = createSocket('udp4');
  await new Promise<void>((resolve) => {
    server.bind(0, LOOPBACK, resolve);
  });
  server.on('message', (data, remote) => {
    onDatagram(data, (bytes) => {
      server.send(bytes, remote.port, remote.address);
    });
  });
  cleanups.push(() => {
    server.close();
  });
  return server.address().port;
}

async function startHttpServer(
  handler: (request: IncomingMessage, response: ServerResponse, body: string) => void,
): Promise<string> {
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      handler(request, response, Buffer.concat(chunks).toString('utf8'));
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, LOOPBACK, resolve);
  });
  cleanups.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
  });
  return `http://${LOOPBACK}:${String((server.address() as AddressInfo).port)}`;
}

describe('NodeNetworkTransport over loopback UDP', () => {
  it('round-trips a datagram and reports the source address and port', async () => {
    const port = await startUdpServer((data, reply) => {
      reply(Uint8Array.from([...data, 0xff]));
    });
    const transport = new NodeNetworkTransport();
    const socket = await transport.openUdpSocket({ localAddress: LOOPBACK });
    cleanups.push(() => {
      socket.close();
    });
    const reply = new Promise<UdpMessage>((resolve) => {
      socket.onMessage(resolve);
    });

    await socket.send(Uint8Array.of(1, 2, 3), port, LOOPBACK);

    expect(await reply).toEqual({ data: Uint8Array.of(1, 2, 3, 0xff), address: LOOPBACK, port });
  });

  it('rejects when the local address is not on this machine', async () => {
    const transport = new NodeNetworkTransport();

    await expect(transport.openUdpSocket({ localAddress: '203.0.113.99' })).rejects.toMatchObject({
      code: 'NETWORK_ERROR',
    });
  });

  it('does not deliver anything after close', async () => {
    const port = await startUdpServer((data, reply) => {
      reply(data);
    });
    const transport = new NodeNetworkTransport();
    const socket = await transport.openUdpSocket({ localAddress: LOOPBACK });
    let delivered = 0;
    socket.onMessage(() => {
      delivered += 1;
    });

    await socket.send(Uint8Array.of(1), port, LOOPBACK);
    socket.close();
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(delivered).toBeLessThanOrEqual(1);
    await expect(socket.send(Uint8Array.of(1), port, LOOPBACK)).rejects.toMatchObject({
      code: 'NETWORK_ERROR',
    });
  });
});

describe('NodeNetworkTransport over loopback HTTP', () => {
  it('performs a GET and returns the body and lowercased headers', async () => {
    const base = await startHttpServer((_request, response) => {
      response.writeHead(200, { 'Content-Type': 'text/xml' });
      response.end('<root/>');
    });

    const response = await new NodeNetworkTransport().httpRequest({
      method: 'GET',
      url: `${base}/rootDesc.xml`,
    });

    expect(response).toMatchObject({
      status: 200,
      headers: { 'content-type': 'text/xml' },
      body: '<root/>',
    });
  });

  it('performs a POST with headers and a UTF-8 body', async () => {
    let seen:
      { method: string | undefined; soapAction: string | undefined; body: string } | undefined;
    const base = await startHttpServer((request, response, body) => {
      seen = { method: request.method, soapAction: request.headers['soapaction'] as string, body };
      response.end('ok');
    });

    await new NodeNetworkTransport().httpRequest({
      method: 'POST',
      url: `${base}/ctl`,
      headers: { SOAPACTION: '"urn:x#Add"' },
      body: 'héllo',
      localAddress: LOOPBACK,
    });

    expect(seen).toEqual({ method: 'POST', soapAction: '"urn:x#Add"', body: 'héllo' });
  });

  it('returns a 500 fault with its body instead of rejecting', async () => {
    const base = await startHttpServer((_request, response) => {
      response.writeHead(500);
      response.end('<fault>718</fault>');
    });

    expect(
      await new NodeNetworkTransport().httpRequest({ method: 'GET', url: `${base}/` }),
    ).toMatchObject({ status: 500, body: '<fault>718</fault>' });
  });

  it('does not follow a redirect', async () => {
    const base = await startHttpServer((_request, response) => {
      response.writeHead(302, { Location: '/elsewhere' });
      response.end();
    });

    expect(
      await new NodeNetworkTransport().httpRequest({ method: 'GET', url: `${base}/` }),
    ).toMatchObject({ status: 302, headers: { location: '/elsewhere' } });
  });

  it('times out when the server never answers', async () => {
    const base = await startHttpServer(() => undefined);

    await expect(
      new NodeNetworkTransport().httpRequest({ method: 'GET', url: `${base}/`, timeoutMs: 100 }),
    ).rejects.toMatchObject({ code: 'NETWORK_TIMEOUT' });
  });

  it('aborts a request in flight', async () => {
    const base = await startHttpServer(() => undefined);
    const controller = new AbortController();
    const pending = new NodeNetworkTransport().httpRequest({
      method: 'GET',
      url: `${base}/`,
      signal: controller.signal,
    });

    setTimeout(() => {
      controller.abort();
    }, 50);

    await expect(pending).rejects.toMatchObject({ code: 'ABORTED' });
  });

  it('rejects with NETWORK_ERROR when nothing is listening', async () => {
    const base = await startHttpServer(() => undefined);
    const closed = base;
    // Stop the server first by running its cleanup, then connect to the dead port.
    await cleanups.pop()?.();

    await expect(
      new NodeNetworkTransport().httpRequest({ method: 'GET', url: `${closed}/` }),
    ).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
  });
});

describe('NatPmpClient over the real transport', () => {
  it('probes, maps, renews, and removes against a loopback gateway', async () => {
    const requests: number[][] = [];
    const gatewayPort = await startUdpServer((data, reply) => {
      const bytes = [...data];
      requests.push(bytes);
      const opcode = bytes[1] ?? -1;
      if (opcode === 0) {
        reply(publicAddressReply({ epoch: 100, address: [203, 0, 113, 7] }));
        return;
      }
      const internalPort = ((bytes[4] ?? 0) << 8) | (bytes[5] ?? 0);
      const lifetime =
        (bytes[8] ?? 0) * 2 ** 24 +
        ((bytes[9] ?? 0) << 16) +
        ((bytes[10] ?? 0) << 8) +
        (bytes[11] ?? 0);
      reply(
        mapReply({
          opcode: 128 + opcode,
          epoch: 100,
          internalPort,
          externalPort: lifetime === 0 ? 0 : 40001,
          lifetime,
        }),
      );
    });
    const client = new NatPmpClient({
      transport: new NodeNetworkTransport(),
      clock: systemClock,
      scheduler: systemScheduler,
      gatewayPort,
    });
    const target = { interfaceAddress: LOOPBACK, gatewayAddress: LOOPBACK };

    expect(await client.probe(target)).toBe(true);
    const mapping = await client.addMapping(target, {
      internalPort: 8080,
      protocol: 'UDP',
      lifetimeSeconds: 600,
    });
    expect(mapping).toMatchObject({
      id: 'nat-pmp/127.0.0.1/UDP/40001',
      externalPort: 40001,
      externalAddress: '203.0.113.7',
      lifetimeSeconds: 600,
    });
    const renewed = await client.renewMapping(mapping);
    expect(renewed.externalPort).toBe(40001);
    await client.removeMapping(renewed);

    const lastRequest = requests.at(-1);
    expect(lastRequest?.slice(8)).toEqual([0, 0, 0, 0]);
  });
});

describe('PcpClient over the real transport', () => {
  it('probes, maps, renews, and removes against a loopback gateway', async () => {
    const requests: number[][] = [];
    const gatewayPort = await startUdpServer((data, reply) => {
      const bytes = [...data];
      requests.push(bytes);
      if (bytes[1] === 0) {
        reply(announceReply({ epoch: 100 }));
        return;
      }
      const lifetime =
        (bytes[4] ?? 0) * 2 ** 24 +
        ((bytes[5] ?? 0) << 16) +
        ((bytes[6] ?? 0) << 8) +
        (bytes[7] ?? 0);
      reply(
        pcpMapReply({
          nonce: bytes.slice(24, 36),
          protocol: bytes[36] ?? 0,
          internalPort: ((bytes[40] ?? 0) << 8) | (bytes[41] ?? 0),
          externalPort: lifetime === 0 ? 0 : 40001,
          externalAddress: mapped(203, 0, 113, 7),
          lifetime,
          epoch: 100,
        }),
      );
    });
    const client = new PcpClient({
      transport: new NodeNetworkTransport(),
      clock: systemClock,
      scheduler: systemScheduler,
      random: systemRandomSource,
      gatewayPort,
    });
    const target = { interfaceAddress: LOOPBACK, gatewayAddress: LOOPBACK };

    expect(await client.probe(target)).toBe(true);
    const mapping = await client.addMapping(target, {
      internalPort: 8080,
      protocol: 'TCP',
      lifetimeSeconds: 600,
    });
    expect(mapping).toMatchObject({
      natProtocol: 'pcp',
      externalPort: 40001,
      externalAddress: '203.0.113.7',
      lifetimeSeconds: 600,
    });
    expect(mapping.protocolData?.['nonce']).toMatch(/^[0-9a-f]{24}$/);

    const renewed = await client.renewMapping(mapping);
    expect(renewed.protocolData?.['nonce']).toBe(mapping.protocolData?.['nonce']);

    await client.removeMapping(renewed);
    const lastRequest = requests.at(-1);
    expect(lastRequest?.slice(4, 8)).toEqual([0, 0, 0, 0]);
    expect(lastRequest?.slice(24, 36)).toEqual(
      Array.from(Buffer.from(mapping.protocolData?.['nonce'] ?? '', 'hex')),
    );
  });
});

describe('UpnpClient over the real transport', () => {
  it('discovers, maps, renews, lists, and removes against a loopback gateway', async () => {
    const actions: string[] = [];
    const baseUrl = await startHttpServer((request, response, body) => {
      if (request.method === 'GET') {
        response.writeHead(200, { 'Content-Type': 'text/xml' });
        response.end(igd2Description('/ctl/IPConn'));
        return;
      }
      const action =
        (request.headers['soapaction'] as string).replace(/"/g, '').split('#')[1] ?? '';
      actions.push(action);
      const port = /<NewExternalPort>(\d+)<\/NewExternalPort>/.exec(body)?.[1] ?? '0';
      const values: Record<string, string> =
        action === 'GetExternalIPAddress'
          ? { NewExternalIPAddress: '203.0.113.7' }
          : action === 'AddAnyPortMapping'
            ? { NewReservedPort: port }
            : {};
      response.writeHead(200, { 'Content-Type': 'text/xml' });
      response.end(soapOk(WAN_IP_2, action, values));
    });
    const ssdpPort = await startUdpServer((data, reply) => {
      if (data.toString('utf8').startsWith('M-SEARCH')) {
        reply(searchResponse({ location: `${baseUrl}/rootDesc.xml` }));
      }
    });
    const client = new UpnpClient({
      transport: new NodeNetworkTransport(),
      clock: systemClock,
      scheduler: systemScheduler,
      random: systemRandomSource,
      ssdpPort,
    });
    const target = { interfaceAddress: LOOPBACK, gatewayAddress: LOOPBACK };

    expect(await client.probe(target)).toBe(true);
    const mapping = await client.addMapping(target, {
      internalPort: 8080,
      externalPort: 8080,
      protocol: 'TCP',
      lifetimeSeconds: 600,
      description: 'loopback',
    });
    expect(mapping).toMatchObject({
      natProtocol: 'upnp',
      externalPort: 8080,
      externalAddress: '203.0.113.7',
      lifetimeSeconds: 600,
    });

    const renewed = await client.renewMapping(mapping);
    expect(renewed.externalPort).toBe(8080);
    await client.removeMapping(renewed);

    expect(actions).toEqual([
      'AddPortMapping',
      'GetExternalIPAddress',
      'AddPortMapping',
      'DeletePortMapping',
    ]);
  });
});

describe('PortManager over the real transport', () => {
  it('maps, renews, notices a gateway restart, and recovers into a new manager', async () => {
    let epoch = 1000;
    const seen: { opcode: number; internalPort: number; lifetime: number }[] = [];
    const gatewayPort = await startUdpServer((data, reply) => {
      const bytes = [...data];
      const opcode = bytes[1] ?? -1;
      if (opcode === 0) {
        reply(publicAddressReply({ epoch, address: [203, 0, 113, 7] }));
        return;
      }
      const internalPort = ((bytes[4] ?? 0) << 8) | (bytes[5] ?? 0);
      const lifetime =
        (bytes[8] ?? 0) * 2 ** 24 +
        ((bytes[9] ?? 0) << 16) +
        ((bytes[10] ?? 0) << 8) +
        (bytes[11] ?? 0);
      seen.push({ opcode, internalPort, lifetime });
      reply(
        mapReply({
          opcode: 128 + opcode,
          epoch,
          internalPort,
          externalPort: lifetime === 0 ? 0 : internalPort + 30000,
          lifetime,
        }),
      );
    });

    const clock = new FakeClock(Date.now());
    const transport = new NodeNetworkTransport();
    const store = new InMemoryMementoStore();
    const target = { interfaceAddress: LOOPBACK, gatewayAddress: LOOPBACK };
    const build = (): PortManager =>
      new PortManager({
        transport,
        clock,
        scheduler: clock,
        random: systemRandomSource,
        locator: new StaticGatewayLocator(target),
        store,
        protocols: ['nat-pmp'],
        clients: [new NatPmpClient({ transport, clock, scheduler: clock, gatewayPort })],
      });

    const first = build();
    const events: PortManagerEvent[] = [];
    first.subscribe((event) => events.push(event));
    await first.start();
    const a = await first.addMapping({ internalPort: 8080, protocol: 'TCP', lifetimeSeconds: 600 });
    await first.addMapping({ internalPort: 9090, protocol: 'UDP', lifetimeSeconds: 600 });
    expect(a).toMatchObject({ externalPort: 38080, externalAddress: '203.0.113.7' });
    expect((await store.load())?.mappings).toHaveLength(2);

    // Time passes and the gateway restarts, so its epoch falls far behind.
    epoch = 3;
    await clock.advanceMsAsync(400_000);
    await vi.waitFor(() => {
      expect(events.filter((event) => event.type === 'mapping-renewed')).toHaveLength(2);
    });
    expect(events.filter((event) => event.type === 'gateway-reset')).toHaveLength(1);

    // The process "crashes" and a new manager adopts what the old one left.
    await first.stop({ removeMappings: false });
    const second = build();
    const result = await second.start({ recovery: { policy: 'adopt' } });
    expect(result.recovery?.results.map((entry) => entry.outcome)).toEqual(['adopted', 'adopted']);
    expect(
      second
        .getMappings()
        .map((mapping) => mapping.externalPort)
        .sort(),
    ).toEqual([38080, 39090]);

    // A polite shutdown removes them from the gateway and empties the store.
    seen.length = 0;
    await second.stop();
    expect(seen.map((request) => request.lifetime)).toEqual([0, 0]);
    expect(await store.load()).toBeUndefined();
    expect(clock.pendingTimerCount).toBe(0);
  });
});
