import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  PcpClient,
  type GatewayTarget,
  type MappingRequest,
  type PcpClientOptions,
  type PortMapping,
  type ProtocolClient,
} from '../src/index.js';
import { FakeClock } from './doubles/fake-clock.js';
import { FakeNetworkTransport } from './doubles/fake-network-transport.js';
import { FakeRandomSource } from './doubles/fake-random-source.js';
import {
  announceReply,
  ipv6,
  mapReply,
  mapped,
  natPmpUnsupportedVersionReply,
  u32,
  ZERO_IPV6,
} from './doubles/pcp-packets.js';

const GATEWAY = '192.168.1.1';
const INTERFACE = '192.168.1.20';
const EXTERNAL = mapped(203, 0, 113, 7);
const START_MS = 1_000_000;
/** What `FakeRandomSource` produces for the first nonce. */
const NONCE_BYTES = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
const NONCE_HEX = '0102030405060708090a0b0c';

const target: GatewayTarget = { interfaceAddress: INTERFACE, gatewayAddress: GATEWAY };
const tcpRequest: MappingRequest = {
  internalPort: 8080,
  externalPort: 8080,
  protocol: 'TCP',
  lifetimeSeconds: 3600,
  description: 'my app',
};

interface Reply {
  readonly data: Uint8Array;
  readonly address?: string;
  readonly port?: number;
}

type Gateway = (request: Uint8Array) => readonly (Reply | Uint8Array)[] | undefined;

/** The fields of a MAP request, read independently of the codec under test. */
function parseMapRequest(request: Uint8Array) {
  const view = new DataView(request.buffer, request.byteOffset, request.byteLength);
  return {
    version: view.getUint8(0),
    opcode: view.getUint8(1),
    lifetime: view.getUint32(4),
    client: [...request.slice(8, 24)],
    nonce: [...request.slice(24, 36)],
    protocol: view.getUint8(36),
    internalPort: view.getUint16(40),
    suggestedPort: view.getUint16(42),
    suggestedAddress: [...request.slice(44, 60)],
  };
}

function setup(
  options: Partial<Pick<PcpClientOptions, 'retry' | 'probeRetry' | 'gatewayPort'>> = {},
  gatewayAddress = GATEWAY,
) {
  const clock = new FakeClock(START_MS);
  const transport = new FakeNetworkTransport();
  const random = new FakeRandomSource();
  const client = new PcpClient({ transport, clock, scheduler: clock, random, ...options });
  const gatewayPort = options.gatewayPort ?? 5351;

  /** Scripts the gateway: called for every datagram the client sends, returns the replies to deliver. */
  function gateway(handler: Gateway): void {
    transport.onUdpSend = (datagram, socket) => {
      for (const item of handler(datagram.data) ?? []) {
        const reply = item instanceof Uint8Array ? { data: item } : item;
        socket.receive({
          data: reply.data,
          address: reply.address ?? gatewayAddress,
          port: reply.port ?? gatewayPort,
        });
      }
    };
  }

  return { clock, transport, random, client, gateway };
}

/** A gateway that grants what is asked for, with overrides. */
function cooperativeGateway(
  grant: { externalPort?: number; lifetime?: number; epoch?: number; address?: number[] } = {},
): Gateway {
  return (request) => {
    if (request[1] === 0) {
      return [announceReply({ epoch: grant.epoch ?? 777 })];
    }
    const asked = parseMapRequest(request);
    return [
      mapReply({
        nonce: asked.nonce,
        protocol: asked.protocol,
        internalPort: asked.internalPort,
        externalPort: grant.externalPort ?? (asked.suggestedPort || 40000),
        externalAddress: grant.address ?? EXTERNAL,
        lifetime: grant.lifetime ?? asked.lifetime,
        epoch: grant.epoch ?? 777,
      }),
    ];
  };
}

/** An error reply to a MAP request, echoing the request as a real gateway does. */
function errorReply(request: Uint8Array, resultCode: number, lifetime = 0): Uint8Array {
  const asked = parseMapRequest(request);
  return mapReply({
    nonce: asked.nonce,
    protocol: asked.protocol,
    internalPort: asked.internalPort,
    externalPort: asked.suggestedPort,
    externalAddress: asked.suggestedAddress,
    lifetime,
    epoch: 5,
    resultCode,
  });
}

function expectAllSocketsClosed(transport: FakeNetworkTransport): void {
  expect(transport.sockets.length).toBeGreaterThan(0);
  for (const socket of transport.sockets) {
    expect(socket.closed).toBe(true);
  }
}

const localPcpMapping = async (): Promise<PortMapping> => {
  const { client, gateway } = setup();
  gateway(cooperativeGateway({ externalPort: 8081, lifetime: 3000, epoch: 777 }));
  return client.addMapping(target, tcpRequest);
};

describe('PcpClient types', () => {
  it('satisfies ProtocolClient and does not offer listMappings', () => {
    expectTypeOf<PcpClient>().toExtend<ProtocolClient>();
    expectTypeOf<PcpClient>().not.toHaveProperty('listMappings');
  });

  it('identifies itself as pcp', () => {
    expect(setup().client.natProtocol).toBe('pcp');
  });

  it.each([0, 65536, 1.5, Number.NaN])('rejects the gateway port %s', (gatewayPort) => {
    expect(() => setup({ gatewayPort })).toThrow(/gatewayPort/);
  });
});

describe('PcpClient.addMapping', () => {
  it('sends the MAP request and builds the mapping from the granted values', async () => {
    const { clock, transport, client, gateway } = setup();
    gateway(cooperativeGateway({ externalPort: 8081, lifetime: 3000, epoch: 777 }));

    const mapping = await client.addMapping(target, tcpRequest);

    expect(mapping).toEqual({
      id: 'pcp/192.168.1.1/TCP/8081',
      natProtocol: 'pcp',
      target,
      protocol: 'TCP',
      internalPort: 8080,
      externalPort: 8081,
      externalAddress: '203.0.113.7',
      lifetimeSeconds: 3000,
      createdAtMs: START_MS,
      expiresAtMs: START_MS + 3_000_000,
      description: 'my app',
      protocolData: { nonce: NONCE_HEX, gatewayEpochSeconds: '777' },
    });
    expect(transport.socketOptions).toEqual([{ localAddress: INTERFACE }]);
    expect(transport.sockets[0]?.sent).toEqual([
      {
        data: Uint8Array.from([
          ...[2, 1, 0, 0, ...u32(3600), ...mapped(192, 168, 1, 20)],
          ...NONCE_BYTES,
          ...[6, 0, 0, 0, 0x1f, 0x90, 0x1f, 0x90],
          ...mapped(0, 0, 0, 0),
        ]),
        port: 5351,
        address: GATEWAY,
      },
    ]);
    expect(clock.pendingTimerCount).toBe(0);
    expectAllSocketsClosed(transport);
  });

  it('suggests external port 0 when none is requested and uses protocol number 17 for UDP', async () => {
    const { transport, client, gateway } = setup();
    gateway(cooperativeGateway());

    const mapping = await client.addMapping(target, {
      internalPort: 9000,
      protocol: 'UDP',
      lifetimeSeconds: 7200,
    });

    const sent = parseMapRequest(transport.sockets[0]?.sent[0]?.data ?? new Uint8Array(0));
    expect(sent).toMatchObject({
      protocol: 17,
      internalPort: 9000,
      suggestedPort: 0,
      lifetime: 7200,
    });
    expect(mapping.externalPort).toBe(40000);
    expect('description' in mapping).toBe(false);
  });

  it('works for an IPv6 target and reports the IPv6 external address', async () => {
    const { transport, client, gateway } = setup({}, '2001:db8::1');
    const v6Target = { interfaceAddress: '2001:db8::5', gatewayAddress: '2001:db8::1' };
    gateway(cooperativeGateway({ address: ipv6(0x2001, 0xdb8, 0, 0, 0, 0, 0, 5) }));

    const mapping = await client.addMapping(v6Target, tcpRequest);

    const sent = parseMapRequest(transport.sockets[0]?.sent[0]?.data ?? new Uint8Array(0));
    expect(sent.client).toEqual(ipv6(0x2001, 0xdb8, 0, 0, 0, 0, 0, 5));
    expect(sent.suggestedAddress).toEqual(ZERO_IPV6);
    expect(mapping.externalAddress).toBe('2001:db8::5');
    expect(mapping.id).toBe('pcp/2001:db8::1/TCP/8080');
  });

  it('caps an absurd granted lifetime at 24 hours', async () => {
    const { client, gateway } = setup();
    gateway(cooperativeGateway({ lifetime: 4_294_967_295 }));

    const mapping = await client.addMapping(target, tcpRequest);

    expect(mapping.lifetimeSeconds).toBe(86_400);
    expect(mapping.expiresAtMs).toBe(START_MS + 86_400_000);
  });

  it.each([
    ['::', ZERO_IPV6],
    ['::ffff:0.0.0.0', mapped(0, 0, 0, 0)],
  ])('leaves the external address out when the gateway sends %s', async (_name, address) => {
    const { client, gateway } = setup();
    gateway(cooperativeGateway({ address }));

    const mapping = await client.addMapping(target, tcpRequest);

    expect('externalAddress' in mapping).toBe(false);
  });

  it.each([
    [1, 'UNSUPPORTED_PROTOCOL'],
    [2, 'PERMISSION_DENIED'],
    [3, 'ROUTER_ERROR'],
    [4, 'UNSUPPORTED_PROTOCOL'],
    [5, 'UNSUPPORTED_PROTOCOL'],
    [6, 'ROUTER_ERROR'],
    [7, 'ROUTER_ERROR'],
    [8, 'QUOTA_EXCEEDED'],
    [9, 'UNSUPPORTED_PROTOCOL'],
    [10, 'QUOTA_EXCEEDED'],
    [11, 'PORT_IN_USE'],
    [12, 'ROUTER_ERROR'],
    [13, 'QUOTA_EXCEEDED'],
    [99, 'ROUTER_ERROR'],
  ])('maps result code %i to %s', async (resultCode, code) => {
    const { transport, client, gateway } = setup();
    gateway((request) => [errorReply(request, resultCode)]);

    await expect(client.addMapping(target, tcpRequest)).rejects.toMatchObject({
      name: 'PortMappingError',
      code,
      natProtocol: 'pcp',
      protocolCode: resultCode,
    });
    expectAllSocketsClosed(transport);
  });

  it('exposes the lifetime of an error reply as retryAfterSeconds, and only when it is positive', async () => {
    const { client, gateway } = setup();
    gateway((request) => [errorReply(request, 8, 1800)]);
    await expect(client.addMapping(target, tcpRequest)).rejects.toMatchObject({
      retryAfterSeconds: 1800,
    });

    gateway((request) => [errorReply(request, 8, 0)]);
    const error: unknown = await client
      .addMapping(target, tcpRequest)
      .catch((caught: unknown) => caught);
    expect(error).not.toHaveProperty('retryAfterSeconds');
  });

  it('explains NOT_AUTHORIZED as a possible nonce mismatch', async () => {
    const { client, gateway } = setup();
    gateway((request) => [errorReply(request, 2, 600)]);

    await expect(client.addMapping(target, tcpRequest)).rejects.toThrow(/different nonce/);
  });

  it('treats a NAT-PMP version 0 reply as UNSUPPORTED_PROTOCOL', async () => {
    const { client, gateway } = setup();
    gateway(() => [natPmpUnsupportedVersionReply(1)]);

    await expect(client.addMapping(target, tcpRequest)).rejects.toMatchObject({
      code: 'UNSUPPORTED_PROTOCOL',
      natProtocol: 'pcp',
    });
  });

  it('retries on the RFC schedule and times out after about 93 seconds', async () => {
    const { clock, transport, random, client, gateway } = setup();
    random.enqueue(NONCE_BYTES);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      random.enqueueFraction(0.5); // a jitter factor of exactly 1
    }
    gateway(() => []);
    const outcome = client.addMapping(target, tcpRequest).then(
      () => undefined,
      (error: unknown) => error,
    );

    await clock.advanceMsAsync(92_999);
    expect(transport.sockets[0]?.sent).toHaveLength(5);
    const nonces = new Set(
      transport.sockets[0]?.sent.map((sent) => parseMapRequest(sent.data).nonce.join()),
    );
    expect(nonces.size).toBe(1);
    await clock.advanceMsAsync(1);

    expect(await outcome).toMatchObject({ code: 'NETWORK_TIMEOUT' });
    expectAllSocketsClosed(transport);
  });

  it('ignores replies that are not ours and keeps waiting for the real one', async () => {
    const { client, gateway } = setup();
    gateway((request) => {
      const asked = parseMapRequest(request);
      const ours = {
        nonce: asked.nonce,
        protocol: asked.protocol,
        internalPort: asked.internalPort,
        externalPort: 9000,
        externalAddress: EXTERNAL,
        lifetime: 100,
        epoch: 1,
      };
      return [
        { data: mapReply({ ...ours, externalPort: 1111 }), address: '192.168.1.99' },
        { data: mapReply({ ...ours, externalPort: 2222 }), port: 9999 },
        mapReply({ ...ours, externalPort: 3333, nonce: NONCE_BYTES.map((byte) => byte + 1) }),
        mapReply({ ...ours, externalPort: 4444, protocol: 17 }),
        mapReply({ ...ours, externalPort: 5555, internalPort: 7777 }),
        mapReply({ ...ours, externalPort: 6666, flagsAndOpcode: 0x80 }),
        mapReply({ ...ours, externalPort: 6667, flagsAndOpcode: 0x01 }),
        mapReply({ ...ours, externalPort: 6668, version: 1 }),
        announceReply({ epoch: 1 }),
        mapReply({ ...ours, externalPort: 9000, lifetime: 1000 }),
      ];
    });

    const mapping = await client.addMapping(target, tcpRequest);

    expect(mapping.externalPort).toBe(9000);
    expect(mapping.lifetimeSeconds).toBe(1000);
  });

  it('ignores an error reply that is too short to echo the request, then takes the real answer', async () => {
    const { client, gateway } = setup();
    // an error reply with opcode 1 but only the 24 byte header cannot echo the request
    gateway((request) => {
      const short = Uint8Array.from([
        2,
        0x81,
        0,
        8,
        ...u32(30),
        ...u32(1),
        ...new Array<number>(12).fill(0),
      ]);
      return [short, ...(cooperativeGateway()(request) ?? [])];
    });

    const mapping = await client.addMapping(target, tcpRequest);

    expect(mapping.externalPort).toBe(8080);
  });

  it('fails with INVALID_RESPONSE when a success reply is too short', async () => {
    const { client, gateway } = setup();
    gateway(() => [
      Uint8Array.from([2, 0x81, 0, 0, ...u32(30), ...u32(1), ...new Array<number>(28).fill(0)]),
    ]);

    await expect(client.addMapping(target, tcpRequest)).rejects.toMatchObject({
      code: 'INVALID_RESPONSE',
      natProtocol: 'pcp',
    });
  });

  it.each([
    ['external port 0', { externalPort: 0, lifetime: 3600 }],
    ['lifetime 0', { externalPort: 8080, lifetime: 0 }],
  ])('fails with INVALID_RESPONSE when a success reply grants %s', async (_name, grant) => {
    const { client, gateway } = setup();
    gateway((request) => {
      const asked = parseMapRequest(request);
      return [
        mapReply({
          nonce: asked.nonce,
          protocol: asked.protocol,
          internalPort: asked.internalPort,
          externalPort: grant.externalPort,
          externalAddress: EXTERNAL,
          lifetime: grant.lifetime,
          epoch: 1,
        }),
      ];
    });

    await expect(client.addMapping(target, tcpRequest)).rejects.toMatchObject({
      code: 'INVALID_RESPONSE',
    });
  });

  it('rejects an invalid request before opening any socket', async () => {
    const { transport, client } = setup();

    await expect(
      client.addMapping(target, { ...tcpRequest, internalPort: 0 }),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(transport.sockets).toHaveLength(0);
  });

  it.each([
    [
      'mixed families',
      { interfaceAddress: INTERFACE, gatewayAddress: '2001:db8::1' },
      'INVALID_ARGUMENT',
    ],
    [
      'a name instead of an address',
      { interfaceAddress: INTERFACE, gatewayAddress: 'router' },
      'INVALID_ARGUMENT',
    ],
    [
      'a zone identifier',
      { interfaceAddress: 'fe80::2%eth0', gatewayAddress: 'fe80::1%eth0' },
      'UNSUPPORTED_PROTOCOL',
    ],
    [
      'a link-local IPv6 source',
      { interfaceAddress: 'fe80::2', gatewayAddress: 'fe80::1' },
      'UNSUPPORTED_PROTOCOL',
    ],
    [
      'a unique local IPv6 source',
      { interfaceAddress: 'fd00::2', gatewayAddress: 'fd00::1' },
      'UNSUPPORTED_PROTOCOL',
    ],
  ])('rejects %s without opening a socket', async (_name, badTarget, code) => {
    const { transport, client } = setup();

    await expect(client.addMapping(badTarget, tcpRequest)).rejects.toMatchObject({ code });
    expect(transport.sockets).toHaveLength(0);
  });

  it('wraps a failure to open the socket as NETWORK_ERROR with the cause', async () => {
    const { transport, client } = setup();
    const cause = new Error('EADDRNOTAVAIL');
    transport.failNextOpen(cause);

    await expect(client.addMapping(target, tcpRequest)).rejects.toMatchObject({
      code: 'NETWORK_ERROR',
      natProtocol: 'pcp',
      cause,
    });
  });

  it('honors the configured gateway port', async () => {
    const { transport, client, gateway } = setup({ gatewayPort: 5350 });
    gateway(cooperativeGateway());

    await client.addMapping(target, tcpRequest);

    expect(transport.sockets[0]?.sent[0]?.port).toBe(5350);
  });

  it('rejects with ABORTED and closes the socket when the signal fires while waiting', async () => {
    const { clock, transport, client, gateway } = setup();
    gateway(() => []);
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
});

describe('PcpClient.renewMapping', () => {
  it('repeats the MAP request with the stored nonce and the granted address, port, and lifetime', async () => {
    const mapping = await localPcpMapping();
    const { transport, client, gateway } = setup();
    gateway(cooperativeGateway({ externalPort: 8082, lifetime: 2000, epoch: 900 }));

    const renewed = await client.renewMapping(mapping);

    const sent = parseMapRequest(transport.sockets[0]?.sent[0]?.data ?? new Uint8Array(0));
    expect(sent).toMatchObject({
      nonce: NONCE_BYTES,
      protocol: 6,
      internalPort: 8080,
      suggestedPort: 8081,
      suggestedAddress: mapped(203, 0, 113, 7),
      lifetime: 3000,
    });
    expect(renewed).toMatchObject({
      id: 'pcp/192.168.1.1/TCP/8082',
      externalPort: 8082,
      lifetimeSeconds: 2000,
      description: 'my app',
      protocolData: { nonce: NONCE_HEX, gatewayEpochSeconds: '900' },
    });
    expect(transport.sockets).toHaveLength(1);
  });

  it('asks for the all-zeros address when the mapping has no external address', async () => {
    const mapping = await localPcpMapping();
    const withoutAddress: Record<string, unknown> = { ...mapping };
    delete withoutAddress['externalAddress'];
    const { transport, client, gateway } = setup();
    gateway(cooperativeGateway());

    await client.renewMapping(withoutAddress as unknown as PortMapping);

    const sent = parseMapRequest(transport.sockets[0]?.sent[0]?.data ?? new Uint8Array(0));
    expect(sent.suggestedAddress).toEqual(mapped(0, 0, 0, 0));
  });

  it.each([
    ['another protocol', (m: PortMapping) => ({ ...m, natProtocol: 'nat-pmp' as const })],
    ['no protocol data', (m: PortMapping) => ({ ...m, protocolData: {} })],
    ['a malformed nonce', (m: PortMapping) => ({ ...m, protocolData: { nonce: 'abc' } })],
  ])('rejects a mapping with %s without opening a socket', async (_name, change) => {
    const mapping = await localPcpMapping();
    const { transport, client } = setup();

    await expect(client.renewMapping(change(mapping))).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
    await expect(client.removeMapping(change(mapping))).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
    expect(transport.sockets).toHaveLength(0);
  });

  it('fails with PERMISSION_DENIED and the hold-down when the gateway holds another nonce', async () => {
    const mapping = await localPcpMapping();
    const { client, gateway } = setup();
    gateway((request) => [errorReply(request, 2, 1200)]);

    await expect(client.renewMapping(mapping)).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
      retryAfterSeconds: 1200,
    });
  });
});

describe('PcpClient.removeMapping', () => {
  it('sends lifetime 0 with zero suggestions and the same nonce', async () => {
    const mapping = await localPcpMapping();
    const { transport, client, gateway } = setup();
    gateway(cooperativeGateway());

    await expect(client.removeMapping(mapping)).resolves.toBeUndefined();

    const sent = parseMapRequest(transport.sockets[0]?.sent[0]?.data ?? new Uint8Array(0));
    expect(sent).toMatchObject({
      nonce: NONCE_BYTES,
      lifetime: 0,
      suggestedPort: 0,
      suggestedAddress: mapped(0, 0, 0, 0),
    });
    expectAllSocketsClosed(transport);
  });

  it('succeeds when the gateway reports the mapping already gone as success', async () => {
    const mapping = await localPcpMapping();
    const { client, gateway } = setup();
    gateway((request) => {
      const asked = parseMapRequest(request);
      return [
        mapReply({
          nonce: asked.nonce,
          protocol: asked.protocol,
          internalPort: asked.internalPort,
          externalPort: 0,
          externalAddress: ZERO_IPV6,
          lifetime: 0,
          epoch: 5,
        }),
      ];
    });

    await expect(client.removeMapping(mapping)).resolves.toBeUndefined();
  });

  it('fails when the gateway refuses', async () => {
    const mapping = await localPcpMapping();
    const { client, gateway } = setup();
    gateway((request) => [errorReply(request, 2)]);

    await expect(client.removeMapping(mapping)).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
    });
  });
});

describe('PcpClient.probe', () => {
  it('sends ANNOUNCE and is true for a version 2 answer', async () => {
    const { transport, client, gateway } = setup();
    gateway(cooperativeGateway());

    await expect(client.probe(target)).resolves.toBe(true);

    expect(transport.sockets[0]?.sent[0]?.data).toEqual(
      Uint8Array.from([2, 0, 0, 0, 0, 0, 0, 0, ...mapped(192, 168, 1, 20)]),
    );
    expectAllSocketsClosed(transport);
  });

  it('is true even when the gateway answers ANNOUNCE with a PCP error', async () => {
    const { client, gateway } = setup();
    gateway(() => [announceReply({ epoch: 1, resultCode: 8 })]);

    await expect(client.probe(target)).resolves.toBe(true);
  });

  it('is false for a NAT-PMP only gateway', async () => {
    const { client, gateway } = setup();
    gateway(() => [natPmpUnsupportedVersionReply(1)]);

    await expect(client.probe(target)).resolves.toBe(false);
  });

  it('is false for UNSUPP_VERSION in a version 2 header', async () => {
    const { client, gateway } = setup();
    gateway(() => [announceReply({ epoch: 1, resultCode: 1 })]);

    await expect(client.probe(target)).resolves.toBe(false);
  });

  it('is false when nothing answers within the probe schedule', async () => {
    const { clock, transport, client, gateway } = setup({
      probeRetry: { initialDelayMs: 1000, maxAttempts: 3 },
    });
    gateway(() => []);
    const outcome = client.probe(target);

    await clock.advanceMsAsync(7000);

    await expect(outcome).resolves.toBe(false);
    expect(transport.sockets[0]?.sent).toHaveLength(3);
    expectAllSocketsClosed(transport);
  });

  it('is false for malformed answers, which are ignored until the schedule ends', async () => {
    const { clock, client, gateway } = setup({
      probeRetry: { initialDelayMs: 1000, maxAttempts: 1 },
    });
    gateway(() => [Uint8Array.of(1, 2, 3), new Uint8Array(24)]);
    const outcome = client.probe(target);

    await clock.advanceMsAsync(1000);

    await expect(outcome).resolves.toBe(false);
  });

  it.each([
    { interfaceAddress: INTERFACE, gatewayAddress: '2001:db8::1' },
    { interfaceAddress: 'fe80::2', gatewayAddress: 'fe80::1' },
    { interfaceAddress: 'nope', gatewayAddress: 'nope' },
  ])('is false without opening a socket for the unusable target %o', async (badTarget) => {
    const { transport, client } = setup();

    await expect(client.probe(badTarget)).resolves.toBe(false);
    expect(transport.sockets).toHaveLength(0);
  });

  it('rejects when the socket cannot be opened', async () => {
    const { transport, client } = setup();
    transport.failNextOpen(new Error('EACCES'));

    await expect(client.probe(target)).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
  });

  it('rejects when aborted', async () => {
    const { client, gateway } = setup();
    gateway(() => []);
    const controller = new AbortController();
    controller.abort();

    await expect(client.probe(target, { signal: controller.signal })).rejects.toMatchObject({
      code: 'ABORTED',
    });
  });
});
