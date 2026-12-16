import { describe, expect, it } from 'vitest';
import {
  StaticGatewayLocator,
  diagnose,
  hintsFor,
  searchUpnpDevices,
  buildReport,
  PortMappingError,
  PortMappingErrorCode,
} from '../src/index.js';
import type { GatewayTarget, ProtocolClient, GatewayLocator } from '../src/index.js';
import type { InterfaceMap } from '../src/gateway/interface-table.js';
import { FakeClock } from './doubles/fake-clock.js';
import { FakeNetworkTransport } from './doubles/fake-network-transport.js';
import { FakeProtocolClient } from './doubles/fake-protocol-client.js';
import { FakeRandomSource } from './doubles/fake-random-source.js';

const target: GatewayTarget = { interfaceAddress: '192.168.1.20', gatewayAddress: '192.168.1.1' };
const NETWORK: InterfaceMap = {
  eth0: [{ address: '192.168.1.20', netmask: '255.255.255.0', family: 'IPv4', internal: false }],
  eth1: [{ address: '10.0.0.5', netmask: '255.255.255.0', family: 'IPv4', internal: false }],
};

function setup(clients: (clock: FakeClock) => readonly ProtocolClient[], locator?: GatewayLocator) {
  const clock = new FakeClock(1000);
  const transport = new FakeNetworkTransport();
  return {
    clock,
    transport,
    run: (extra = {}) =>
      diagnose({
        transport,
        clock,
        scheduler: clock,
        random: new FakeRandomSource(),
        locator: locator ?? new StaticGatewayLocator(target),
        interfaceTable: () => NETWORK,
        createClients: () => clients(clock),
        ...extra,
      }),
  };
}

function client(
  clock: FakeClock,
  natProtocol: 'pcp' | 'nat-pmp' | 'upnp',
  answered: boolean | Error,
  external?: string,
): FakeProtocolClient {
  const fake = new FakeProtocolClient(natProtocol, clock);
  fake.probeHandler = () =>
    answered instanceof Error ? Promise.reject(answered) : Promise.resolve(answered);
  if (external !== undefined) {
    Object.assign(fake, { getExternalAddress: () => Promise.resolve(external) });
  }
  return fake;
}

describe('diagnose', () => {
  it('reports what each protocol did and the external address', async () => {
    const { run } = setup((clock) => [
      client(clock, 'pcp', false),
      client(clock, 'nat-pmp', true, '203.0.113.9'),
    ]);
    const { gateways } = await run();
    expect(gateways).toHaveLength(1);
    expect(gateways[0]).toMatchObject({
      gatewayAddress: '192.168.1.1',
      interfaceName: 'eth0',
      externalAddress: '203.0.113.9',
      externalKind: 'documentation',
      protocols: [
        { natProtocol: 'pcp', answered: false },
        { natProtocol: 'nat-pmp', answered: true },
      ],
    });
  });

  it('hints at a double NAT', async () => {
    const { run } = setup((clock) => [client(clock, 'nat-pmp', true, '10.9.8.7')]);
    const { gateways } = await run();
    expect(gateways[0]?.externalKind).toBe('private');
    expect(gateways[0]?.hints.join(' ')).toContain('double NAT');
  });

  it('records a probe that fails locally and keeps going', async () => {
    const { run } = setup((clock) => [
      client(clock, 'pcp', new PortMappingError(PortMappingErrorCode.NETWORK_ERROR, 'no socket')),
      client(clock, 'upnp', true),
    ]);
    const { gateways } = await run();
    expect(gateways[0]?.protocols[0]).toMatchObject({
      answered: false,
      error: { code: PortMappingErrorCode.NETWORK_ERROR },
    });
    expect(gateways[0]?.protocols[1]?.answered).toBe(true);
  });

  it('rethrows when aborted', async () => {
    const { run } = setup((clock) => [client(clock, 'pcp', new Error('aborted'))]);
    const controller = new AbortController();
    controller.abort();
    await expect(run({ signal: controller.signal })).rejects.toThrow();
  });

  it('visits every gateway a locator lists', async () => {
    const second: GatewayTarget = { interfaceAddress: '10.0.0.5', gatewayAddress: '10.0.0.1' };
    const locator: GatewayLocator = {
      locate: () => Promise.resolve(target),
      locateAll: () => Promise.resolve([target, second]),
    };
    const { run } = setup((clock) => [client(clock, 'pcp', true)], locator);
    const { gateways, collector } = await run();
    expect(gateways.map((gateway) => gateway.gatewayAddress)).toEqual(['192.168.1.1', '10.0.0.1']);
    expect(gateways[1]?.interfaceName).toBe('eth1');
    expect(collector.snapshot()).toBeDefined();
  });

  it('falls back to locate when the locator cannot list', async () => {
    const locator: GatewayLocator = { locate: () => Promise.resolve(target) };
    const { run } = setup((clock) => [client(clock, 'pcp', true)], locator);
    expect((await run()).gateways).toHaveLength(1);
  });

  it('feeds a report with no leaks', async () => {
    const { clock, run } = setup((c) => [client(c, 'nat-pmp', true, '203.0.113.9')]);
    const { gateways, collector } = await run();
    const text = JSON.stringify({ ...buildReport({ collector, clock, gateways }), redaction: 0 });
    expect(text).not.toMatch(/192\.168|203\.0\.113/);
  });

  it('searches every interface only when asked', async () => {
    const { clock, transport, run } = setup((c) => [client(c, 'pcp', true)]);
    await run();
    expect(transport.sockets).toHaveLength(0);
    transport.onUdpSend = (_datagram, socket) => {
      socket.receive({
        data: new TextEncoder().encode(
          'HTTP/1.1 200 OK\r\nST: urn:schemas-upnp-org:device:InternetGatewayDevice:1\r\nLOCATION: http://10.0.0.1:5000/d.xml\r\n\r\n',
        ),
        address: '10.0.0.1',
        port: 1900,
      });
    };
    const pending = run({ interfaces: 'all', scanListenMs: 100 });
    await clock.advanceMsAsync(100);
    const result = await pending;
    expect(result.devices).toHaveLength(2);
    const notes = result.collector.snapshot().entries.filter((entry) => entry.kind === 'note');
    expect(notes.some((entry) => entry.source === 'scan')).toBe(true);
  });
});

describe('hintsFor', () => {
  it('says so when nothing answers', () => {
    expect(hintsFor([{ natProtocol: 'pcp', answered: false }], []).join(' ')).toContain(
      'no protocol answered',
    );
  });

  it('notes carrier grade NAT, unroutable addresses and disagreement', () => {
    const answered = [{ natProtocol: 'pcp' as const, answered: true }];
    expect(hintsFor(answered, ['100.64.1.1']).join(' ')).toContain('carrier grade');
    expect(hintsFor(answered, ['0.0.0.0']).join(' ')).toContain('cannot be reached');
    expect(hintsFor(answered, ['8.8.8.8', '8.8.4.4']).join(' ')).toContain('different');
  });
});

describe('searchUpnpDevices', () => {
  it('collects answers per interface and closes its sockets', async () => {
    const clock = new FakeClock(0);
    const transport = new FakeNetworkTransport();
    transport.onUdpSend = (datagram, socket) => {
      expect(datagram.address).toBe('239.255.255.250');
      socket.receive({
        data: new TextEncoder().encode(
          'HTTP/1.1 200 OK\r\nST: urn:schemas-upnp-org:device:InternetGatewayDevice:1\r\nLOCATION: http://10.0.0.1:5000/d.xml\r\n\r\n',
        ),
        address: '10.0.0.1',
        port: 1900,
      });
    };
    const pending = searchUpnpDevices({
      transport,
      scheduler: clock,
      interfaces: {
        ...NETWORK,
        lo: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', internal: true }],
      },
      listenMs: 100,
    });
    await clock.advanceMsAsync(100);
    const found = await pending;
    expect(found).toHaveLength(2);
    expect(found.map((device) => device.interfaceName).sort()).toEqual(['eth0', 'eth1']);
    expect(transport.sockets.every((socket) => socket.closed)).toBe(true);
    expect(transport.socketOptions.every((options) => options.multicastTtl !== undefined)).toBe(
      true,
    );
  });

  it('skips an interface that cannot open a socket', async () => {
    const clock = new FakeClock(0);
    const transport = new FakeNetworkTransport();
    transport.failNextOpen(new Error('denied'));
    const pending = searchUpnpDevices({
      transport,
      scheduler: clock,
      interfaces: NETWORK,
      listenMs: 10,
    });
    await clock.advanceMsAsync(10);
    expect(await pending).toEqual([]);
  });
});
