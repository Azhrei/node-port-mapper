import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  PortMappingError,
  UpnpClient,
  type GatewayTarget,
  type HttpRequest,
  type HttpResponse,
  type MappingRequest,
  type PortMapping,
  type ProtocolClient,
  type UpnpClientOptions,
} from '../src/index.js';
import { FakeClock } from './doubles/fake-clock.js';
import { FakeNetworkTransport } from './doubles/fake-network-transport.js';
import { FakeRandomSource } from './doubles/fake-random-source.js';
import {
  WAN_IP_1,
  WAN_IP_2,
  description,
  igd1Description,
  igd2Description,
  searchResponse,
  soapFault,
  soapOk,
} from './doubles/upnp-fixtures.js';

const GATEWAY = '192.168.1.1';
const INTERFACE = '192.168.1.20';
const LOCATION = `http://${GATEWAY}:5000/rootDesc.xml`;
const CONTROL = `http://${GATEWAY}:5000/ctl/IPConn`;
const START_MS = 1_000_000;

const target: GatewayTarget = { interfaceAddress: INTERFACE, gatewayAddress: GATEWAY };
const tcpRequest: MappingRequest = {
  internalPort: 8080,
  externalPort: 8080,
  protocol: 'TCP',
  lifetimeSeconds: 3600,
  description: 'my app',
};

type SoapReply = string | { readonly status: number; readonly body: string };
type SoapHandler = (action: string, args: Record<string, string>) => SoapReply;

interface GatewayScript {
  readonly description?: string;
  readonly location?: string;
  /** Who answers searches. Defaults to unicast. */
  readonly answers?: 'unicast' | 'multicast' | 'both' | 'none';
  readonly soap?: SoapHandler;
  readonly serviceType?: string;
}

function parseArgs(body: string): Record<string, string> {
  const args: Record<string, string> = {};
  for (const match of body.matchAll(/<(New\w+)>([^<]*)<\/\1>/g)) {
    args[match[1] ?? ''] = (match[2] ?? '')
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&');
  }
  return args;
}

function actionOf(request: HttpRequest): string {
  const header = request.headers?.['SOAPACTION'] ?? '';
  return header.replace(/"/g, '').split('#')[1] ?? '';
}

/** A router that grants everything. */
const cooperative =
  (serviceType: string): SoapHandler =>
  (action, args) => {
    switch (action) {
      case 'AddAnyPortMapping':
        return soapOk(serviceType, action, { NewReservedPort: args['NewExternalPort'] ?? '0' });
      case 'GetExternalIPAddress':
        return soapOk(serviceType, action, { NewExternalIPAddress: '203.0.113.7' });
      default:
        return soapOk(serviceType, action);
    }
  };

function setup(
  options: Partial<Pick<UpnpClientOptions, 'ssdpPort' | 'probeRetry' | 'httpTimeoutMs'>> = {},
) {
  const clock = new FakeClock(START_MS);
  const transport = new FakeNetworkTransport();
  const random = new FakeRandomSource();
  const client = new UpnpClient({ transport, clock, scheduler: clock, random, ...options });
  const ssdpPort = options.ssdpPort ?? 1900;
  const soapCalls: { action: string; args: Record<string, string>; request: HttpRequest }[] = [];

  function gateway(script: GatewayScript = {}): void {
    const serviceType = script.serviceType ?? WAN_IP_2;
    const answers = script.answers ?? 'unicast';
    const handler = script.soap ?? cooperative(serviceType);
    transport.onUdpSend = (datagram, socket) => {
      const text = new TextDecoder().decode(datagram.data);
      if (!text.startsWith('M-SEARCH')) {
        return;
      }
      const isUnicast = datagram.address === GATEWAY;
      const isMulticast = datagram.address === '239.255.255.250';
      if (
        (isUnicast && answers !== 'multicast' && answers !== 'none') ||
        (isMulticast && (answers === 'multicast' || answers === 'both'))
      ) {
        socket.receive({
          data: searchResponse({ location: script.location ?? LOCATION }),
          address: GATEWAY,
          port: ssdpPort,
        });
      }
    };
    transport.httpHandler = (request): HttpResponse => {
      if (request.method === 'GET') {
        return {
          status: 200,
          headers: {},
          body: script.description ?? igd2Description('/ctl/IPConn'),
        };
      }
      const action = actionOf(request);
      const args = parseArgs(request.body ?? '');
      soapCalls.push({ action, args, request });
      const reply = handler(action, args);
      return typeof reply === 'string'
        ? { status: reply.includes('<s:Fault>') ? 500 : 200, headers: {}, body: reply }
        : { status: reply.status, headers: {}, body: reply.body };
    };
  }

  return { clock, transport, random, client, gateway, soapCalls };
}

function expectAllSocketsClosed(transport: FakeNetworkTransport): void {
  for (const socket of transport.sockets) {
    expect(socket.closed).toBe(true);
  }
}

describe('UpnpClient types', () => {
  it('satisfies ProtocolClient and offers listMappings', () => {
    expectTypeOf<UpnpClient>().toExtend<ProtocolClient>();
    expectTypeOf<UpnpClient>().toHaveProperty('listMappings');
  });

  it('identifies itself as upnp', () => {
    expect(setup().client.natProtocol).toBe('upnp');
  });

  it.each([0, 65536, 1.5])('rejects the SSDP port %s', (ssdpPort) => {
    expect(() => setup({ ssdpPort })).toThrow(/ssdpPort/);
  });
});

describe('UpnpClient.probe', () => {
  it('searches by unicast and multicast from one socket and fetches the description', async () => {
    const { transport, client, gateway } = setup();
    gateway();

    await expect(client.probe(target)).resolves.toBe(true);

    expect(transport.socketOptions).toEqual([{ localAddress: INTERFACE, multicastTtl: 2 }]);
    const sent = transport.sockets[0]?.sent ?? [];
    const decode = (index: number): string => new TextDecoder().decode(sent[index]?.data);
    expect(sent[0]).toMatchObject({ port: 1900, address: GATEWAY });
    expect(decode(0)).toContain(`HOST: ${GATEWAY}:1900\r\n`);
    expect(decode(0)).not.toContain('MX:');
    expect(sent[1]).toMatchObject({ port: 1900, address: '239.255.255.250' });
    expect(decode(1)).toContain('HOST: 239.255.255.250:1900\r\n');
    expect(decode(1)).toContain('MX: 1\r\n');
    expect(decode(0)).toContain('ST: urn:schemas-upnp-org:device:InternetGatewayDevice:1\r\n');
    expect(transport.httpRequests).toHaveLength(1);
    expect(transport.httpRequests[0]).toMatchObject({
      method: 'GET',
      url: LOCATION,
      localAddress: INTERFACE,
      timeoutMs: 5000,
    });
    expectAllSocketsClosed(transport);
  });

  it('works when only the multicast search is answered', async () => {
    const { client, gateway } = setup();
    gateway({ answers: 'multicast' });

    await expect(client.probe(target)).resolves.toBe(true);
  });

  it('is false when nothing answers within the schedule', async () => {
    const { clock, transport, client, gateway } = setup();
    gateway({ answers: 'none' });
    const outcome = client.probe(target);

    await clock.advanceMsAsync(7000);

    await expect(outcome).resolves.toBe(false);
    expect(transport.sockets[0]?.sent.length).toBe(6);
    expect(transport.httpRequests).toHaveLength(0);
    expectAllSocketsClosed(transport);
    expect(clock.pendingTimerCount).toBe(0);
  });

  it('ignores answers from another address and answers for other devices', async () => {
    const { clock, transport, client } = setup({
      probeRetry: { initialDelayMs: 100, maxAttempts: 1 },
    });
    transport.onUdpSend = (_datagram, socket) => {
      socket.receive({
        data: searchResponse({ location: LOCATION }),
        address: '192.168.1.99',
        port: 1900,
      });
      socket.receive({
        data: searchResponse({
          location: LOCATION,
          st: 'urn:schemas-upnp-org:device:MediaServer:1',
        }),
        address: GATEWAY,
        port: 1900,
      });
    };
    const outcome = client.probe(target);

    await clock.advanceMsAsync(100);

    await expect(outcome).resolves.toBe(false);
    expect(transport.httpRequests).toHaveLength(0);
  });

  it('is false when the description points at another host, without fetching it', async () => {
    const { transport, client, gateway } = setup();
    gateway({ location: 'http://10.9.9.9/desc.xml' });

    await expect(client.probe(target)).resolves.toBe(false);
    expect(transport.httpRequests).toHaveLength(0);
  });

  it('is false when the control URL is on another host', async () => {
    const { client, gateway } = setup();
    gateway({
      description: description({
        connections: [[{ type: WAN_IP_1, controlUrl: 'http://10.9.9.9/ctl' }]],
      }),
    });

    await expect(client.probe(target)).resolves.toBe(false);
  });

  it('is false for a description with no WAN connection service', async () => {
    const { client, gateway } = setup();
    gateway({ description: description({ connections: [[]] }) });

    await expect(client.probe(target)).resolves.toBe(false);
  });

  it.each([
    ['an HTTP error', { status: 500, headers: {}, body: '' }],
    ['a network error', new PortMappingError('NETWORK_ERROR', 'boom')],
    ['garbage', { status: 200, headers: {}, body: 'not xml' }],
  ])('is false when the description fetch fails with %s', async (_name, outcome) => {
    const { transport, client, gateway } = setup();
    gateway();
    transport.httpHandler = () => outcome;

    await expect(client.probe(target)).resolves.toBe(false);
  });

  it('is false for an IPv6 target without opening a socket', async () => {
    const { transport, client } = setup();

    await expect(
      client.probe({ interfaceAddress: '2001:db8::2', gatewayAddress: '2001:db8::1' }),
    ).resolves.toBe(false);
    expect(transport.sockets).toHaveLength(0);
  });

  it('falls back to a plain socket, and unicast only, when multicast cannot be set up', async () => {
    const { transport, client, gateway } = setup();
    gateway();
    const open = transport.openUdpSocket.bind(transport);
    transport.openUdpSocket = (options) =>
      options.multicastTtl === undefined
        ? open(options)
        : Promise.reject(new PortMappingError('NETWORK_ERROR', 'no multicast'));

    await expect(client.probe(target)).resolves.toBe(true);

    expect(transport.socketOptions).toEqual([{ localAddress: INTERFACE }]);
    const sent = transport.sockets[0]?.sent ?? [];
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.every((datagram) => datagram.address === GATEWAY)).toBe(true);
  });

  it('rejects when no socket can be opened at all', async () => {
    const { transport, client } = setup();
    transport.openUdpSocket = () => Promise.reject(new Error('EACCES'));

    await expect(client.probe(target)).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
  });

  it('rejects when aborted', async () => {
    const { client, gateway } = setup();
    gateway({ answers: 'none' });
    const controller = new AbortController();
    controller.abort();

    await expect(client.probe(target, { signal: controller.signal })).rejects.toMatchObject({
      code: 'ABORTED',
    });
  });
});

const ADD_ARGUMENT_NAMES = [
  'NewRemoteHost',
  'NewExternalPort',
  'NewProtocol',
  'NewInternalPort',
  'NewInternalClient',
  'NewEnabled',
  'NewPortMappingDescription',
  'NewLeaseDuration',
];

/** Wraps the cooperative router with per-action overrides. */
function router(
  serviceType: string,
  overrides: Partial<Record<string, SoapHandler>> = {},
): SoapHandler {
  const base = cooperative(serviceType);
  return (action, args) => overrides[action]?.(action, args) ?? base(action, args);
}

describe('UpnpClient.addMapping', () => {
  it('sends AddPortMapping with the requested port in the documented order and builds the mapping', async () => {
    const { clock, transport, client, gateway, soapCalls } = setup();
    gateway();

    const mapping = await client.addMapping(target, tcpRequest);

    expect(soapCalls.map((call) => call.action)).toEqual([
      'AddPortMapping',
      'GetExternalIPAddress',
    ]);
    const add = soapCalls[0];
    expect(add?.args).toEqual({
      NewRemoteHost: '',
      NewExternalPort: '8080',
      NewProtocol: 'TCP',
      NewInternalPort: '8080',
      NewInternalClient: INTERFACE,
      NewEnabled: '1',
      NewPortMappingDescription: 'my app',
      NewLeaseDuration: '3600',
    });
    expect([...(add?.request.body ?? '').matchAll(/<(New\w+)>/g)].map((match) => match[1])).toEqual(
      ADD_ARGUMENT_NAMES,
    );
    expect(add?.request).toMatchObject({
      method: 'POST',
      url: CONTROL,
      localAddress: INTERFACE,
      timeoutMs: 5000,
      headers: {
        'Content-Type': 'text/xml; charset="utf-8"',
        SOAPACTION: `"${WAN_IP_2}#AddPortMapping"`,
      },
    });
    expect(add?.request.body).toContain(`<u:AddPortMapping xmlns:u="${WAN_IP_2}">`);
    expect(mapping).toEqual({
      id: 'upnp/192.168.1.1/TCP/8080',
      natProtocol: 'upnp',
      target,
      protocol: 'TCP',
      internalPort: 8080,
      externalPort: 8080,
      externalAddress: '203.0.113.7',
      lifetimeSeconds: 3600,
      createdAtMs: START_MS,
      expiresAtMs: START_MS + 3_600_000,
      description: 'my app',
      protocolData: { controlUrl: CONTROL, serviceType: WAN_IP_2, leaseMode: 'timed' },
    });
    expect(clock.pendingTimerCount).toBe(0);
    expectAllSocketsClosed(transport);
  });

  it('discovers once and reuses the endpoint for later calls, including after probe', async () => {
    const { transport, client, gateway } = setup();
    gateway();

    await client.probe(target);
    await client.addMapping(target, tcpRequest);
    await client.addMapping(target, { ...tcpRequest, externalPort: 8081 });

    expect(transport.sockets).toHaveLength(1);
    expect(transport.httpRequests.filter((request) => request.method === 'GET')).toHaveLength(1);
  });

  it('uses AddAnyPortMapping on a version 2 service when no external port is requested', async () => {
    const { client, gateway, soapCalls } = setup();
    gateway({
      soap: router(WAN_IP_2, {
        AddAnyPortMapping: (action) => soapOk(WAN_IP_2, action, { NewReservedPort: '40001' }),
      }),
    });

    const mapping = await client.addMapping(target, {
      internalPort: 9000,
      protocol: 'UDP',
      lifetimeSeconds: 7200,
    });

    expect(soapCalls[0]?.action).toBe('AddAnyPortMapping');
    expect(soapCalls[0]?.args).toMatchObject({
      NewExternalPort: '9000',
      NewProtocol: 'UDP',
      NewInternalPort: '9000',
      NewPortMappingDescription: 'node-port-mapper',
      NewLeaseDuration: '7200',
    });
    expect(mapping).toMatchObject({
      externalPort: 40001,
      id: 'upnp/192.168.1.1/UDP/40001',
    });
    expect('description' in mapping).toBe(false);
  });

  it('fails with INVALID_RESPONSE when AddAnyPortMapping reports no usable port', async () => {
    const { client, gateway } = setup();
    gateway({
      soap: router(WAN_IP_2, {
        AddAnyPortMapping: (action) => soapOk(WAN_IP_2, action, { NewReservedPort: '0' }),
      }),
    });

    await expect(
      client.addMapping(target, { internalPort: 9000, protocol: 'UDP', lifetimeSeconds: 60 }),
    ).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
  });

  it('uses AddPortMapping with equal ports on a version 1 service when no port is requested', async () => {
    const { client, gateway, soapCalls } = setup();
    gateway({ description: igd1Description(), serviceType: WAN_IP_1 });

    const mapping = await client.addMapping(target, {
      internalPort: 9000,
      protocol: 'TCP',
      lifetimeSeconds: 60,
    });

    expect(soapCalls[0]).toMatchObject({
      action: 'AddPortMapping',
      args: { NewExternalPort: '9000', NewInternalPort: '9000' },
    });
    expect(mapping.protocolData?.['serviceType']).toBe(WAN_IP_1);
  });

  it('tries random ports after a conflict on version 1 when no port was demanded', async () => {
    const { random, client, gateway, soapCalls } = setup();
    random.enqueueFraction(0.5).enqueueFraction(0);
    gateway({
      description: igd1Description(),
      serviceType: WAN_IP_1,
      soap: router(WAN_IP_1, {
        AddPortMapping: (action, args) =>
          args['NewExternalPort'] === '49152'
            ? soapOk(WAN_IP_1, action)
            : soapFault(718, 'ConflictInMappingEntry'),
      }),
    });

    const mapping = await client.addMapping(target, {
      internalPort: 9000,
      protocol: 'TCP',
      lifetimeSeconds: 60,
    });

    expect(
      soapCalls
        .filter((call) => call.action === 'AddPortMapping')
        .map((call) => call.args['NewExternalPort']),
    ).toEqual(['9000', '57344', '49152']);
    expect(mapping.externalPort).toBe(49152);
  });

  it('gives up with PORT_IN_USE after three random ports', async () => {
    const { client, gateway, soapCalls } = setup();
    gateway({
      description: igd1Description(),
      serviceType: WAN_IP_1,
      soap: router(WAN_IP_1, { AddPortMapping: () => soapFault(718) }),
    });

    await expect(
      client.addMapping(target, { internalPort: 9000, protocol: 'TCP', lifetimeSeconds: 60 }),
    ).rejects.toMatchObject({ code: 'PORT_IN_USE', protocolCode: 718 });
    expect(soapCalls).toHaveLength(4);
  });

  it('fails at once with PORT_IN_USE when a demanded port conflicts', async () => {
    const { client, gateway, soapCalls } = setup();
    gateway({ soap: router(WAN_IP_2, { AddPortMapping: () => soapFault(718) }) });

    await expect(client.addMapping(target, tcpRequest)).rejects.toMatchObject({
      code: 'PORT_IN_USE',
    });
    expect(soapCalls).toHaveLength(1);
  });

  it('retries once with equal ports after error 724', async () => {
    const { client, gateway, soapCalls } = setup();
    gateway({
      soap: router(WAN_IP_2, {
        AddPortMapping: (action, args) =>
          args['NewExternalPort'] === args['NewInternalPort']
            ? soapOk(WAN_IP_2, action)
            : soapFault(724),
      }),
    });

    const mapping = await client.addMapping(target, { ...tcpRequest, externalPort: 8081 });

    expect(mapping.externalPort).toBe(8080);
    expect(
      soapCalls
        .filter((call) => call.action === 'AddPortMapping')
        .map((call) => call.args['NewExternalPort']),
    ).toEqual(['8081', '8080']);
  });

  it('retries with lease 0 after error 725, keeps the requested lifetime, and records permanent', async () => {
    const { client, gateway, soapCalls } = setup();
    gateway({
      soap: router(WAN_IP_2, {
        AddPortMapping: (action, args) =>
          args['NewLeaseDuration'] === '0' ? soapOk(WAN_IP_2, action) : soapFault(725),
      }),
    });

    const mapping = await client.addMapping(target, tcpRequest);

    expect(
      soapCalls
        .filter((call) => call.action === 'AddPortMapping')
        .map((call) => call.args['NewLeaseDuration']),
    ).toEqual(['3600', '0']);
    expect(mapping.lifetimeSeconds).toBe(3600);
    expect(mapping.protocolData?.['leaseMode']).toBe('permanent');
  });

  it('runs each of the 724 and 725 workarounds at most once', async () => {
    const { client, gateway, soapCalls } = setup();
    gateway({ soap: router(WAN_IP_2, { AddPortMapping: () => soapFault(724) }) });
    await expect(
      client.addMapping(target, { ...tcpRequest, externalPort: 8081 }),
    ).rejects.toMatchObject({
      protocolCode: 724,
    });
    expect(soapCalls).toHaveLength(2);

    soapCalls.length = 0;
    gateway({ soap: router(WAN_IP_2, { AddPortMapping: () => soapFault(725) }) });
    await expect(client.addMapping(target, tcpRequest)).rejects.toMatchObject({
      protocolCode: 725,
    });
    expect(soapCalls).toHaveLength(2);
  });

  it('clamps the lease to 1 to 604800 seconds', async () => {
    const { client, gateway, soapCalls } = setup();
    gateway();

    const long = await client.addMapping(target, { ...tcpRequest, lifetimeSeconds: 4_294_967_295 });
    const short = await client.addMapping(target, {
      ...tcpRequest,
      externalPort: 8082,
      lifetimeSeconds: 1,
    });

    expect(soapCalls[0]?.args['NewLeaseDuration']).toBe('604800');
    expect(long.lifetimeSeconds).toBe(604_800);
    expect(short.lifetimeSeconds).toBe(1);
  });

  it('escapes the description in the request body', async () => {
    const { client, gateway, soapCalls } = setup();
    gateway();

    await client.addMapping(target, { ...tcpRequest, description: 'a<b>&"c"' });

    expect(soapCalls[0]?.request.body).toContain(
      '<NewPortMappingDescription>a&lt;b&gt;&amp;&quot;c&quot;</NewPortMappingDescription>',
    );
    expect(soapCalls[0]?.args['NewPortMappingDescription']).toBe('a<b>&"c"');
  });

  it.each([
    [606, 'PERMISSION_DENIED'],
    [728, 'QUOTA_EXCEEDED'],
    [729, 'PORT_IN_USE'],
    [501, 'ROUTER_ERROR'],
    [401, 'UNSUPPORTED_PROTOCOL'],
    [799, 'ROUTER_ERROR'],
  ])('maps fault %i to %s', async (errorCode, code) => {
    const { client, gateway } = setup();
    gateway({ soap: router(WAN_IP_2, { AddPortMapping: () => soapFault(errorCode) }) });

    await expect(client.addMapping(target, tcpRequest)).rejects.toMatchObject({
      code,
      natProtocol: 'upnp',
      protocolCode: errorCode,
    });
  });

  it('reports an HTTP error that is not a fault as ROUTER_ERROR, and a garbage success as INVALID_RESPONSE', async () => {
    const { client, gateway } = setup();
    gateway({ soap: router(WAN_IP_2, { AddPortMapping: () => ({ status: 503, body: 'busy' }) }) });
    await expect(client.addMapping(target, tcpRequest)).rejects.toMatchObject({
      code: 'ROUTER_ERROR',
      message: expect.stringContaining('503') as string,
    });

    gateway({
      soap: router(WAN_IP_2, { AddPortMapping: () => ({ status: 200, body: 'garbage' }) }),
    });
    await expect(client.addMapping(target, tcpRequest)).rejects.toMatchObject({
      code: 'INVALID_RESPONSE',
    });
  });

  it.each([
    ['a failing lookup', () => soapFault(501)],
    ['0.0.0.0', (action: string) => soapOk(WAN_IP_2, action, { NewExternalIPAddress: '0.0.0.0' })],
    ['an empty answer', (action: string) => soapOk(WAN_IP_2, action, { NewExternalIPAddress: '' })],
    [
      'a non-address',
      (action: string) => soapOk(WAN_IP_2, action, { NewExternalIPAddress: 'soon' }),
    ],
  ])('leaves the external address out after %s, and still succeeds', async (_name, reply) => {
    const { client, gateway } = setup();
    gateway({ soap: router(WAN_IP_2, { GetExternalIPAddress: (action) => reply(action) }) });

    const mapping = await client.addMapping(target, tcpRequest);

    expect('externalAddress' in mapping).toBe(false);
  });

  it('fails with UNSUPPORTED_PROTOCOL when no gateway answers', async () => {
    const { clock, client, gateway } = setup();
    gateway({ answers: 'none' });
    const outcome = client.addMapping(target, tcpRequest).then(
      () => undefined,
      (error: unknown) => error,
    );

    await clock.advanceMsAsync(7000);

    expect(await outcome).toMatchObject({ code: 'UNSUPPORTED_PROTOCOL', natProtocol: 'upnp' });
  });

  it('fails with INVALID_RESPONSE when the description or control URL is not on the gateway', async () => {
    const first = setup();
    first.gateway({ location: 'http://10.9.9.9/desc.xml' });
    await expect(first.client.addMapping(target, tcpRequest)).rejects.toMatchObject({
      code: 'INVALID_RESPONSE',
    });

    const second = setup();
    second.gateway({
      description: description({
        connections: [[{ type: WAN_IP_1, controlUrl: 'http://10.9.9.9/ctl' }]],
      }),
    });
    await expect(second.client.addMapping(target, tcpRequest)).rejects.toMatchObject({
      code: 'INVALID_RESPONSE',
    });
    expect(second.soapCalls).toHaveLength(0);
  });

  it('rejects bad input before touching the network', async () => {
    const { transport, client } = setup();

    await expect(
      client.addMapping(target, { ...tcpRequest, internalPort: 0 }),
    ).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
    await expect(
      client.addMapping(
        { interfaceAddress: '2001:db8::2', gatewayAddress: '2001:db8::1' },
        tcpRequest,
      ),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_PROTOCOL' });
    expect(transport.sockets).toHaveLength(0);
  });

  it('forgets a cached endpoint that now answers 404 and discovers again', async () => {
    const { transport, client, gateway, soapCalls } = setup();
    gateway();
    await client.probe(target);
    let first = true;
    const original = transport.httpHandler;
    transport.httpHandler = (request) => {
      if (request.method === 'POST' && first) {
        first = false;
        return { status: 404, headers: {}, body: '' };
      }
      return original?.(request);
    };

    const mapping = await client.addMapping(target, tcpRequest);

    expect(mapping.externalPort).toBe(8080);
    expect(transport.sockets).toHaveLength(2);
    expect(soapCalls.map((call) => call.action)).toContain('AddPortMapping');
  });

  it('rejects with ABORTED and closes the socket when aborted during discovery', async () => {
    const { clock, transport, client, gateway } = setup();
    gateway({ answers: 'none' });
    const controller = new AbortController();
    const outcome = client.addMapping(target, tcpRequest, { signal: controller.signal }).then(
      () => undefined,
      (error: unknown) => error,
    );

    await clock.advanceMsAsync(1000);
    controller.abort();

    expect(await outcome).toMatchObject({ code: 'ABORTED' });
    expectAllSocketsClosed(transport);
    expect(clock.pendingTimerCount).toBe(0);
  });

  it('passes a network failure of a SOAP call through unchanged', async () => {
    const { transport, client, gateway } = setup();
    gateway();
    await client.probe(target);
    const original = transport.httpHandler;
    transport.httpHandler = (request) =>
      request.method === 'POST' &&
      request.headers?.['SOAPACTION']?.includes('AddPortMapping') === true
        ? new PortMappingError('NETWORK_TIMEOUT', 'slow')
        : original?.(request);

    await expect(client.addMapping(target, tcpRequest)).rejects.toMatchObject({
      code: 'NETWORK_TIMEOUT',
    });
  });
});

describe('UpnpClient.renewMapping and removeMapping', () => {
  async function granted(): Promise<{ mapping: PortMapping; ctx: ReturnType<typeof setup> }> {
    const ctx = setup();
    ctx.gateway();
    const mapping = await ctx.client.addMapping(target, tcpRequest);
    ctx.soapCalls.length = 0;
    return { mapping, ctx };
  }

  /** A client with an empty endpoint cache, as after a restart, on the same fake network. */
  function freshClient(ctx: ReturnType<typeof setup>): UpnpClient {
    return new UpnpClient({
      transport: ctx.transport,
      clock: ctx.clock,
      scheduler: ctx.clock,
      random: ctx.random,
    });
  }

  it('repeats AddPortMapping with the mapping values on the stored endpoint, without discovery', async () => {
    const { mapping, ctx } = await granted();
    const socketsBefore = ctx.transport.sockets.length;
    ctx.clock.advanceMs(1_800_000);

    const renewed = await freshClient(ctx).renewMapping(mapping);

    expect(ctx.transport.sockets).toHaveLength(socketsBefore);
    expect(ctx.soapCalls).toHaveLength(1);
    expect(ctx.soapCalls[0]).toMatchObject({
      action: 'AddPortMapping',
      args: {
        NewExternalPort: '8080',
        NewInternalPort: '8080',
        NewInternalClient: INTERFACE,
        NewPortMappingDescription: 'my app',
        NewLeaseDuration: '3600',
      },
    });
    expect(renewed).toEqual({
      ...mapping,
      createdAtMs: START_MS + 1_800_000,
      expiresAtMs: START_MS + 1_800_000 + 3_600_000,
    });
  });

  it('renews a permanent mapping with lease 0', async () => {
    const { mapping, ctx } = await granted();

    await ctx.client.renewMapping({
      ...mapping,
      protocolData: { ...mapping.protocolData, leaseMode: 'permanent' },
    });

    expect(ctx.soapCalls[0]?.args['NewLeaseDuration']).toBe('0');
  });

  it('rediscovers when the stored control URL is not on the gateway', async () => {
    const { mapping, ctx } = await granted();
    const socketsBefore = ctx.transport.sockets.length;

    const renewed = await freshClient(ctx).renewMapping({
      ...mapping,
      protocolData: { ...mapping.protocolData, controlUrl: 'http://10.9.9.9/ctl' },
    });

    expect(ctx.transport.sockets).toHaveLength(socketsBefore + 1);
    expect(renewed.protocolData?.['controlUrl']).toBe(CONTROL);
  });

  it('rediscovers once when the stored endpoint is gone', async () => {
    const { mapping, ctx } = await granted();
    const socketsBefore = ctx.transport.sockets.length;
    const original = ctx.transport.httpHandler;
    let first = true;
    ctx.transport.httpHandler = (request) => {
      if (request.method === 'POST' && first) {
        first = false;
        return { status: 404, headers: {}, body: '' };
      }
      return original?.(request);
    };

    await expect(freshClient(ctx).renewMapping(mapping)).resolves.toMatchObject({
      externalPort: 8080,
    });
    expect(ctx.transport.sockets).toHaveLength(socketsBefore + 1);
  });

  it('surfaces a refused renewal', async () => {
    const { mapping, ctx } = await granted();
    ctx.gateway({ soap: router(WAN_IP_2, { AddPortMapping: () => soapFault(606) }) });

    await expect(ctx.client.renewMapping(mapping)).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
    });
  });

  it('sends DeletePortMapping in the documented order', async () => {
    const { mapping, ctx } = await granted();

    await expect(ctx.client.removeMapping(mapping)).resolves.toBeUndefined();

    expect(ctx.soapCalls).toHaveLength(1);
    expect(ctx.soapCalls[0]).toMatchObject({
      action: 'DeletePortMapping',
      args: { NewRemoteHost: '', NewExternalPort: '8080', NewProtocol: 'TCP' },
    });
    expect(
      [...(ctx.soapCalls[0]?.request.body ?? '').matchAll(/<(New\w+)>/g)].map((m) => m[1]),
    ).toEqual(['NewRemoteHost', 'NewExternalPort', 'NewProtocol']);
  });

  it('counts a mapping that is already gone (714) as removed', async () => {
    const { mapping, ctx } = await granted();
    ctx.gateway({ soap: router(WAN_IP_2, { DeletePortMapping: () => soapFault(714) }) });

    await expect(ctx.client.removeMapping(mapping)).resolves.toBeUndefined();
  });

  it('fails on any other fault', async () => {
    const { mapping, ctx } = await granted();
    ctx.gateway({ soap: router(WAN_IP_2, { DeletePortMapping: () => soapFault(606) }) });

    await expect(ctx.client.removeMapping(mapping)).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
    });
  });

  it('rejects a mapping made by another protocol without touching the network', async () => {
    const { mapping, ctx } = await granted();
    const sockets = ctx.transport.sockets.length;
    const other = { ...mapping, natProtocol: 'pcp' as const };

    await expect(ctx.client.renewMapping(other)).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
    await expect(ctx.client.removeMapping(other)).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
    expect(ctx.transport.sockets).toHaveLength(sockets);
    expect(ctx.soapCalls).toHaveLength(0);
  });
});

describe('UpnpClient.listMappings', () => {
  const entry = (overrides: Record<string, string> = {}): Record<string, string> => ({
    NewRemoteHost: '',
    NewExternalPort: '8080',
    NewProtocol: 'TCP',
    NewInternalPort: '8080',
    NewInternalClient: INTERFACE,
    NewEnabled: '1',
    NewPortMappingDescription: 'my app',
    NewLeaseDuration: '600',
    ...overrides,
  });

  const table =
    (rows: readonly Record<string, string>[], endFault = 713): SoapHandler =>
    (action, args) => {
      if (action !== 'GetGenericPortMappingEntry') {
        return cooperative(WAN_IP_2)(action, args);
      }
      const row = rows[Number(args['NewPortMappingIndex'])];
      return row === undefined ? soapFault(endFault) : soapOk(WAN_IP_2, action, row);
    };

  it('reads entries by index until the gateway reports the end, keeping only this interface', async () => {
    const { client, gateway, soapCalls } = setup();
    gateway({
      soap: table([
        entry(),
        entry({
          NewExternalPort: '9000',
          NewInternalPort: '9001',
          NewProtocol: 'udp',
          NewPortMappingDescription: '',
          NewLeaseDuration: '0',
        }),
        entry({ NewInternalClient: '192.168.1.99', NewExternalPort: '8100' }),
        entry({ NewRemoteHost: '1.2.3.4', NewExternalPort: '8200' }),
        entry({ NewExternalPort: 'zero' }),
        entry({ NewProtocol: 'GRE', NewExternalPort: '8300' }),
      ]),
    });

    const mappings = await client.listMappings(target);

    expect(soapCalls.map((call) => call.args['NewPortMappingIndex'])).toEqual([
      '0',
      '1',
      '2',
      '3',
      '4',
      '5',
      '6',
    ]);
    expect(mappings).toEqual([
      {
        id: 'upnp/192.168.1.1/TCP/8080',
        natProtocol: 'upnp',
        target,
        protocol: 'TCP',
        internalPort: 8080,
        externalPort: 8080,
        lifetimeSeconds: 600,
        createdAtMs: START_MS,
        expiresAtMs: START_MS + 600_000,
        description: 'my app',
        protocolData: { controlUrl: CONTROL, serviceType: WAN_IP_2, leaseMode: 'timed' },
      },
      {
        id: 'upnp/192.168.1.1/UDP/9000',
        natProtocol: 'upnp',
        target,
        protocol: 'UDP',
        internalPort: 9001,
        externalPort: 9000,
        lifetimeSeconds: 0,
        createdAtMs: START_MS,
        expiresAtMs: Number.MAX_SAFE_INTEGER,
        protocolData: { controlUrl: CONTROL, serviceType: WAN_IP_2, leaseMode: 'permanent' },
      },
    ]);
  });

  it('also treats 714 as the end of the table', async () => {
    const { client, gateway } = setup();
    gateway({ soap: table([entry()], 714) });

    await expect(client.listMappings(target)).resolves.toHaveLength(1);
  });

  it('stops after 256 entries', async () => {
    const { client, gateway, soapCalls } = setup();
    gateway({ soap: () => soapOk(WAN_IP_2, 'GetGenericPortMappingEntry', entry()) });

    const mappings = await client.listMappings(target);

    expect(soapCalls).toHaveLength(256);
    expect(mappings).toHaveLength(256);
  });

  it('returns an empty list for an empty table', async () => {
    const { client, gateway } = setup();
    gateway({ soap: table([]) });

    await expect(client.listMappings(target)).resolves.toEqual([]);
  });

  it('fails with PERMISSION_DENIED when the gateway refuses to list', async () => {
    const { client, gateway } = setup();
    gateway({ soap: () => soapFault(606) });

    await expect(client.listMappings(target)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  });

  it('rejects an IPv6 target', async () => {
    const { client } = setup();

    await expect(
      client.listMappings({ interfaceAddress: '2001:db8::2', gatewayAddress: '2001:db8::1' }),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_PROTOCOL' });
  });
});
