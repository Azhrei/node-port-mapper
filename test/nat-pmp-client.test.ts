import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  NatPmpClient,
  type GatewayTarget,
  type MappingRequest,
  type PortMapping,
  type ProtocolClient,
} from '../src/index.js';
import type { NatPmpClientOptions } from '../src/index.js';
import { FakeClock } from './doubles/fake-clock.js';
import { FakeNetworkTransport } from './doubles/fake-network-transport.js';
import {
  mapReply,
  publicAddressReply,
  unsupportedVersionReply,
} from './doubles/nat-pmp-packets.js';

const GATEWAY = '192.168.1.1';
const INTERFACE = '192.168.1.20';
const EXTERNAL = [203, 0, 113, 7] as const;
const START_MS = 1_000_000;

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

function setup(
  options: Partial<Pick<NatPmpClientOptions, 'retry' | 'probeRetry' | 'gatewayPort'>> = {},
) {
  const clock = new FakeClock(START_MS);
  const transport = new FakeNetworkTransport();
  const client = new NatPmpClient({ transport, clock, scheduler: clock, ...options });
  const gatewayPort = options.gatewayPort ?? 5351;

  /** Scripts the gateway: called for every datagram the client sends, returns the replies to deliver. */
  function gateway(handler: Gateway): void {
    transport.onUdpSend = (datagram, socket) => {
      for (const item of handler(datagram.data) ?? []) {
        const reply = item instanceof Uint8Array ? { data: item } : item;
        socket.receive({
          data: reply.data,
          address: reply.address ?? GATEWAY,
          port: reply.port ?? gatewayPort,
        });
      }
    };
  }

  return { clock, transport, client, gateway };
}

/** A gateway that grants the requested mapping with the given overrides and knows its address. */
function cooperativeGateway(
  grant: { externalPort?: number; lifetime?: number; epoch?: number } = {},
): Gateway {
  return (request) => {
    const opcode = request[1] ?? -1;
    if (opcode === 0) {
      return [publicAddressReply({ epoch: grant.epoch ?? 777, address: EXTERNAL })];
    }
    const view = new DataView(request.buffer, request.byteOffset, request.byteLength);
    return [
      mapReply({
        opcode: 128 + opcode,
        epoch: grant.epoch ?? 777,
        internalPort: view.getUint16(4),
        externalPort: grant.externalPort ?? view.getUint16(6),
        lifetime: grant.lifetime ?? view.getUint32(8),
      }),
    ];
  };
}

function expectAllSocketsClosed(transport: FakeNetworkTransport): void {
  expect(transport.sockets.length).toBeGreaterThan(0);
  for (const socket of transport.sockets) {
    expect(socket.closed).toBe(true);
  }
}

describe('NatPmpClient types', () => {
  it('satisfies ProtocolClient and does not offer listMappings', () => {
    expectTypeOf<NatPmpClient>().toExtend<ProtocolClient>();
    expectTypeOf<NatPmpClient>().not.toHaveProperty('listMappings');
  });

  it('identifies itself as nat-pmp', () => {
    expect(setup().client.natProtocol).toBe('nat-pmp');
  });
});

describe('NatPmpClient.addMapping', () => {
  it('sends the map request, builds the mapping from the granted values, and adds the address', async () => {
    const { clock, transport, client, gateway } = setup();
    gateway(cooperativeGateway({ externalPort: 8081, lifetime: 3000, epoch: 777 }));

    const mapping = await client.addMapping(target, tcpRequest);

    expect(mapping).toEqual({
      id: 'nat-pmp/192.168.1.1/TCP/8081',
      natProtocol: 'nat-pmp',
      target,
      protocol: 'TCP',
      internalPort: 8080,
      externalPort: 8081,
      externalAddress: '203.0.113.7',
      lifetimeSeconds: 3000,
      createdAtMs: START_MS,
      expiresAtMs: START_MS + 3_000_000,
      description: 'my app',
      protocolData: { gatewayEpochSeconds: '777' },
    });
    expect(clock.pendingTimerCount).toBe(0);
    expect(transport.socketOptions).toEqual([
      { localAddress: INTERFACE },
      { localAddress: INTERFACE },
    ]);
    expect(transport.sockets[0]?.sent).toEqual([
      {
        data: Uint8Array.of(0, 2, 0, 0, 0x1f, 0x90, 0x1f, 0x90, 0, 0, 0x0e, 0x10),
        port: 5351,
        address: GATEWAY,
      },
    ]);
    expect(transport.sockets[1]?.sent[0]?.data).toEqual(Uint8Array.of(0, 0));
    expectAllSocketsClosed(transport);
  });

  it('suggests external port 0 when none is requested and uses the UDP opcode', async () => {
    const { transport, client, gateway } = setup();
    gateway(cooperativeGateway({ externalPort: 40000 }));

    const mapping = await client.addMapping(target, {
      internalPort: 9000,
      protocol: 'UDP',
      lifetimeSeconds: 7200,
    });

    expect(transport.sockets[0]?.sent[0]?.data).toEqual(
      Uint8Array.of(0, 1, 0, 0, 0x23, 0x28, 0, 0, 0, 0, 0x1c, 0x20),
    );
    expect(mapping.externalPort).toBe(40000);
    expect('description' in mapping).toBe(false);
  });

  it('leaves the address out, and still succeeds, when the address lookup times out', async () => {
    const { clock, client, gateway } = setup({
      probeRetry: { initialDelayMs: 250, maxAttempts: 1 },
    });
    gateway((request) => (request[1] === 0 ? [] : cooperativeGateway()(request)));

    const pending = client.addMapping(target, tcpRequest);
    await clock.advanceMsAsync(250);
    const mapping = await pending;

    expect(mapping.externalPort).toBe(8080);
    expect('externalAddress' in mapping).toBe(false);
  });

  it('still returns the mapping when the caller aborts during the address lookup', async () => {
    const { client, gateway } = setup();
    const controller = new AbortController();
    gateway((request) => {
      if (request[1] === 0) {
        controller.abort();
        return [];
      }
      return cooperativeGateway()(request);
    });

    const mapping = await client.addMapping(target, tcpRequest, { signal: controller.signal });

    expect(mapping.externalPort).toBe(8080);
    expect('externalAddress' in mapping).toBe(false);
  });

  it.each([
    [1, 'UNSUPPORTED_PROTOCOL'],
    [2, 'PERMISSION_DENIED'],
    [3, 'ROUTER_ERROR'],
    [4, 'QUOTA_EXCEEDED'],
    [5, 'UNSUPPORTED_PROTOCOL'],
    [99, 'ROUTER_ERROR'],
  ])('maps result code %i to %s', async (resultCode, code) => {
    const { transport, client, gateway } = setup();
    gateway((request) => [
      mapReply({
        opcode: 128 + (request[1] ?? 0),
        resultCode,
        epoch: 5,
        internalPort: 8080,
        externalPort: 0,
        lifetime: 0,
      }),
    ]);

    await expect(client.addMapping(target, tcpRequest)).rejects.toMatchObject({
      name: 'PortMappingError',
      code,
      natProtocol: 'nat-pmp',
      protocolCode: resultCode,
    });
    expectAllSocketsClosed(transport);
  });

  it('treats the 8-byte unsupported version reply as UNSUPPORTED_PROTOCOL whatever its opcode', async () => {
    for (const opcode of [0, 128, 130]) {
      const { client, gateway } = setup();
      gateway(() => [unsupportedVersionReply({ epoch: 1, opcode })]);

      await expect(client.addMapping(target, tcpRequest)).rejects.toMatchObject({
        code: 'UNSUPPORTED_PROTOCOL',
        protocolCode: 1,
      });
    }
  });

  it('retries on the RFC schedule and times out after about 128 seconds', async () => {
    const { clock, transport, client, gateway } = setup();
    gateway(() => []);
    const outcome = client.addMapping(target, tcpRequest).then(
      () => undefined,
      (error: unknown) => error,
    );

    await clock.advanceMsAsync(127_749);
    expect(transport.sockets[0]?.sent).toHaveLength(9);
    await clock.advanceMsAsync(1);

    expect(await outcome).toMatchObject({ code: 'NETWORK_TIMEOUT' });
    expectAllSocketsClosed(transport);
  });

  it('succeeds when a reply arrives only after some retries', async () => {
    const { clock, transport, client, gateway } = setup();
    let sends = 0;
    gateway((request) => {
      sends += 1;
      if (request[1] === 0 || sends >= 3) {
        return cooperativeGateway()(request);
      }
      return [];
    });

    const pending = client.addMapping(target, tcpRequest);
    await clock.advanceMsAsync(750);
    const mapping = await pending;

    expect(mapping.externalPort).toBe(8080);
    expect(transport.sockets[0]?.sent).toHaveLength(3);
  });

  it('ignores replies from the wrong address or port and for other requests', async () => {
    const { client, gateway } = setup();
    gateway((request) => {
      if (request[1] === 0) {
        return cooperativeGateway()(request);
      }
      return [
        {
          data: mapReply({
            opcode: 130,
            epoch: 1,
            internalPort: 8080,
            externalPort: 1111,
            lifetime: 5,
          }),
          address: '192.168.1.99',
        },
        {
          data: mapReply({
            opcode: 130,
            epoch: 1,
            internalPort: 8080,
            externalPort: 2222,
            lifetime: 5,
          }),
          port: 9999,
        },
        publicAddressReply({ epoch: 1, address: EXTERNAL }),
        mapReply({ opcode: 129, epoch: 1, internalPort: 8080, externalPort: 3333, lifetime: 5 }),
        mapReply({ opcode: 130, epoch: 1, internalPort: 7777, externalPort: 4444, lifetime: 5 }),
        mapReply({ opcode: 130, epoch: 1, internalPort: 8080, externalPort: 8090, lifetime: 1000 }),
      ];
    });

    const mapping = await client.addMapping(target, tcpRequest, {});

    expect(mapping.externalPort).toBe(8090);
    expect(mapping.lifetimeSeconds).toBe(1000);
  });

  it('fails with INVALID_RESPONSE when a matching reply is too short', async () => {
    const { client, gateway } = setup();
    gateway(() => [Uint8Array.of(0, 130, 0, 0, 0, 0, 0, 1, 0x1f, 0x90, 0x1f, 0x90)]);

    await expect(client.addMapping(target, tcpRequest)).rejects.toMatchObject({
      code: 'INVALID_RESPONSE',
      natProtocol: 'nat-pmp',
    });
  });

  it.each([
    ['external port 0', { externalPort: 0, lifetime: 3600 }],
    ['lifetime 0', { externalPort: 8080, lifetime: 0 }],
  ])('fails with INVALID_RESPONSE when a success reply grants %s', async (_name, grant) => {
    const { client, gateway } = setup();
    gateway(cooperativeGateway(grant));

    await expect(client.addMapping(target, tcpRequest)).rejects.toMatchObject({
      code: 'INVALID_RESPONSE',
    });
  });

  it('rejects an invalid request before opening any socket', async () => {
    const { transport, client } = setup();

    await expect(
      client.addMapping(target, { ...tcpRequest, internalPort: 0 }),
    ).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
    expect(transport.sockets).toHaveLength(0);
  });

  it.each([
    ['interface', { interfaceAddress: 'fe80::1', gatewayAddress: GATEWAY }],
    ['gateway', { interfaceAddress: INTERFACE, gatewayAddress: '2001:db8::1' }],
  ])('rejects an IPv6 %s address without opening a socket', async (_name, ipv6Target) => {
    const { transport, client } = setup();

    await expect(client.addMapping(ipv6Target, tcpRequest)).rejects.toMatchObject({
      code: 'UNSUPPORTED_PROTOCOL',
    });
    expect(transport.sockets).toHaveLength(0);
  });

  it('uses a custom gateway port', async () => {
    const { transport, client, gateway } = setup({ gatewayPort: 5352 });
    gateway(cooperativeGateway());

    await client.addMapping(target, tcpRequest);

    expect(transport.sockets[0]?.sent[0]?.port).toBe(5352);
  });

  it('reports a socket that cannot be opened as NETWORK_ERROR with the cause', async () => {
    const { transport, client } = setup();
    const cause = new Error('EADDRNOTAVAIL');
    transport.failNextOpen(cause);

    await expect(client.addMapping(target, tcpRequest)).rejects.toMatchObject({
      code: 'NETWORK_ERROR',
      natProtocol: 'nat-pmp',
      cause,
    });
  });

  it('rejects with ABORTED and closes the socket when the signal fires while waiting', async () => {
    const { clock, transport, client, gateway } = setup();
    gateway(() => []);
    const controller = new AbortController();
    const outcome = client.addMapping(target, tcpRequest, { signal: controller.signal }).then(
      () => undefined,
      (error: unknown) => error,
    );

    await clock.advanceMsAsync(300);
    controller.abort();

    expect(await outcome).toMatchObject({ code: 'ABORTED' });
    expectAllSocketsClosed(transport);
    expect(clock.pendingTimerCount).toBe(0);
  });
});

describe('NatPmpClient.probe', () => {
  it('resolves true for a successful public address reply', async () => {
    const { client, gateway } = setup();
    gateway(() => [publicAddressReply({ epoch: 1, address: EXTERNAL })]);

    expect(await client.probe(target)).toBe(true);
  });

  it('resolves true when the gateway answers with a non-version error', async () => {
    const { client, gateway } = setup();
    gateway(() => [publicAddressReply({ epoch: 1, address: [0, 0, 0, 0], resultCode: 3 })]);

    expect(await client.probe(target)).toBe(true);
  });

  it('resolves false when the gateway says the version is unsupported', async () => {
    const { client, gateway } = setup();
    gateway(() => [unsupportedVersionReply({ epoch: 1 })]);

    expect(await client.probe(target)).toBe(false);
  });

  it('resolves false after the short probe schedule, about 3.75 seconds, when nothing answers', async () => {
    const { clock, transport, client, gateway } = setup();
    gateway(() => []);
    let result: boolean | undefined;
    void client.probe(target).then((value) => {
      result = value;
    });

    await clock.advanceMsAsync(3749);
    expect(result).toBeUndefined();
    expect(transport.sockets[0]?.sent).toHaveLength(4);
    await clock.advanceMsAsync(1);

    expect(result).toBe(false);
    expectAllSocketsClosed(transport);
  });

  it('honors a custom probe schedule', async () => {
    const { clock, client, gateway } = setup({
      probeRetry: { initialDelayMs: 10, maxAttempts: 2 },
    });
    gateway(() => []);
    const result = client.probe(target);

    await clock.advanceMsAsync(30);

    expect(await result).toBe(false);
  });

  it('resolves false for a malformed reply', async () => {
    const { client, gateway } = setup();
    gateway(() => [Uint8Array.of(0, 128, 0, 0, 0, 0, 0, 1)]);

    expect(await client.probe(target)).toBe(false);
  });

  it('resolves false for IPv6 addresses without opening a socket', async () => {
    const { transport, client } = setup();

    expect(await client.probe({ interfaceAddress: 'fe80::1', gatewayAddress: 'fe80::2' })).toBe(
      false,
    );
    expect(transport.sockets).toHaveLength(0);
  });

  it('rejects when aborted', async () => {
    const { client } = setup();
    const controller = new AbortController();
    controller.abort();

    await expect(client.probe(target, { signal: controller.signal })).rejects.toMatchObject({
      code: 'ABORTED',
    });
  });

  it('rejects for a local transport failure', async () => {
    const { transport, client } = setup();
    transport.failNextOpen(new Error('no route'));

    await expect(client.probe(target)).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
  });
});

describe('NatPmpClient.renewMapping', () => {
  async function addInitial(setupResult: ReturnType<typeof setup>): Promise<PortMapping> {
    setupResult.gateway(cooperativeGateway({ externalPort: 8081, lifetime: 3000, epoch: 500 }));
    return setupResult.client.addMapping(target, tcpRequest);
  }

  it('repeats the request with the granted port and lifetime and refreshes the lease', async () => {
    const context = setup();
    const original = await addInitial(context);
    context.clock.advanceMs(1_500_000);
    context.gateway(cooperativeGateway({ epoch: 1500 }));
    context.transport.sockets.length = 0;

    const renewed = await context.client.renewMapping(original);

    expect(context.transport.sockets[0]?.sent[0]?.data).toEqual(
      Uint8Array.of(0, 2, 0, 0, 0x1f, 0x90, 0x1f, 0x91, 0, 0, 0x0b, 0xb8),
    );
    expect(renewed).toEqual({
      ...original,
      createdAtMs: START_MS + 1_500_000,
      expiresAtMs: START_MS + 1_500_000 + 3_000_000,
      protocolData: { gatewayEpochSeconds: '1500' },
    });
  });

  it('returns the new port when the gateway grants a different one', async () => {
    const context = setup();
    const original = await addInitial(context);
    context.gateway(cooperativeGateway({ externalPort: 55555 }));

    const renewed = await context.client.renewMapping(original);

    expect(renewed.externalPort).toBe(55555);
    expect(renewed.id).toBe('nat-pmp/192.168.1.1/TCP/55555');
  });

  it('keeps the external address and description of the old mapping', async () => {
    const context = setup();
    const original = await addInitial(context);
    context.gateway((request) => (request[1] === 0 ? [] : cooperativeGateway()(request)));

    const renewed = await context.client.renewMapping(original);

    expect(renewed.externalAddress).toBe('203.0.113.7');
    expect(renewed.description).toBe('my app');
  });

  it('propagates a gateway refusal', async () => {
    const context = setup();
    const original = await addInitial(context);
    context.gateway((request) => [
      mapReply({
        opcode: 128 + (request[1] ?? 0),
        resultCode: 4,
        epoch: 1,
        internalPort: 8080,
        externalPort: 0,
        lifetime: 0,
      }),
    ]);

    await expect(context.client.renewMapping(original)).rejects.toMatchObject({
      code: 'QUOTA_EXCEEDED',
    });
  });

  it('rejects a mapping made by another protocol', async () => {
    const context = setup();
    const original = await addInitial(context);

    await expect(
      context.client.renewMapping({ ...original, natProtocol: 'pcp' }),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });
});

describe('NatPmpClient.removeMapping', () => {
  const mapping: PortMapping = {
    id: 'nat-pmp/192.168.1.1/TCP/8081',
    natProtocol: 'nat-pmp',
    target,
    protocol: 'TCP',
    internalPort: 8080,
    externalPort: 8081,
    lifetimeSeconds: 3000,
    createdAtMs: START_MS,
    expiresAtMs: START_MS + 3_000_000,
  };

  it('sends lifetime 0 and external port 0 and resolves on success', async () => {
    const { transport, client, gateway } = setup();
    gateway((request) => [
      mapReply({
        opcode: 128 + (request[1] ?? 0),
        epoch: 1,
        internalPort: 8080,
        externalPort: 0,
        lifetime: 0,
      }),
    ]);

    await expect(client.removeMapping(mapping)).resolves.toBeUndefined();

    expect(transport.sockets[0]?.sent[0]?.data).toEqual(
      Uint8Array.of(0, 2, 0, 0, 0x1f, 0x90, 0, 0, 0, 0, 0, 0),
    );
    expectAllSocketsClosed(transport);
  });

  it('propagates a refusal such as a manually configured mapping', async () => {
    const { client, gateway } = setup();
    gateway((request) => [
      mapReply({
        opcode: 128 + (request[1] ?? 0),
        resultCode: 2,
        epoch: 1,
        internalPort: 8080,
        externalPort: 0,
        lifetime: 0,
      }),
    ]);

    await expect(client.removeMapping(mapping)).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
      protocolCode: 2,
    });
  });

  it('rejects an IPv6 mapping and a mapping from another protocol', async () => {
    const { transport, client } = setup();

    await expect(
      client.removeMapping({
        ...mapping,
        target: { interfaceAddress: 'fe80::1', gatewayAddress: 'fe80::2' },
      }),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_PROTOCOL' });
    await expect(client.removeMapping({ ...mapping, natProtocol: 'upnp' })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
    expect(transport.sockets).toHaveLength(0);
  });
});

describe('NatPmpClient.getExternalAddress', () => {
  it('returns the gateway external address', async () => {
    const { client, gateway } = setup();
    gateway(() => [publicAddressReply({ epoch: 1, address: EXTERNAL })]);

    expect(await client.getExternalAddress(target)).toBe('203.0.113.7');
  });

  it('throws the mapped error for a failure reply', async () => {
    const { client, gateway } = setup();
    gateway(() => [publicAddressReply({ epoch: 1, address: [0, 0, 0, 0], resultCode: 3 })]);

    await expect(client.getExternalAddress(target)).rejects.toMatchObject({
      code: 'ROUTER_ERROR',
      protocolCode: 3,
    });
  });

  it('uses the full retry schedule', async () => {
    const { clock, transport, client, gateway } = setup({
      retry: { initialDelayMs: 100, maxAttempts: 2 },
    });
    gateway(() => []);
    const outcome = client.getExternalAddress(target).then(
      () => undefined,
      (error: unknown) => error,
    );

    await clock.advanceMsAsync(300);

    expect(await outcome).toMatchObject({ code: 'NETWORK_TIMEOUT' });
    expect(transport.sockets[0]?.sent).toHaveLength(2);
  });

  it('rejects an IPv6 target', async () => {
    const { client } = setup();

    await expect(
      client.getExternalAddress({ interfaceAddress: 'fe80::1', gatewayAddress: 'fe80::2' }),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_PROTOCOL' });
  });
});

describe('NatPmpClient construction', () => {
  it.each([0, 65536, 1.5])('rejects gatewayPort %s', (gatewayPort) => {
    const clock = new FakeClock();

    expect(
      () =>
        new NatPmpClient({
          transport: new FakeNetworkTransport(),
          clock,
          scheduler: clock,
          gatewayPort,
        }),
    ).toThrow(/gatewayPort/);
  });
});
