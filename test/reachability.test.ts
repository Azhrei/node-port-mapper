import { describe, expect, it } from 'vitest';
import {
  DiagnosticsCollector,
  EchoIpReachabilityChecker,
  PortMappingError,
  PortMappingErrorCode,
  buildReport,
  createDiagnostics,
  nodeTcpListenerFactory,
} from '../src/index.js';
import type { GatewayTarget, TcpListenerFactory } from '../src/index.js';
import { createServer } from 'node:net';
import { FakeClock } from './doubles/fake-clock.js';
import { FakeNetworkTransport } from './doubles/fake-network-transport.js';

const target: GatewayTarget = { interfaceAddress: '192.168.1.20', gatewayAddress: '192.168.1.1' };

class FakeListeners implements TcpListenerFactory {
  readonly opened: { address: string; port: number }[] = [];
  closed = 0;
  failWith: Error | undefined;
  listen(options: { address: string; port: number }) {
    if (this.failWith !== undefined) return Promise.reject(this.failWith);
    this.opened.push(options);
    return Promise.resolve({
      close: () => {
        this.closed += 1;
        return Promise.resolve();
      },
    });
  }
}

function setup(minIntervalSeconds = 60) {
  const clock = new FakeClock(1000);
  const transport = new FakeNetworkTransport();
  const listeners = new FakeListeners();
  const checker = new EchoIpReachabilityChecker({
    transport,
    listeners,
    clock,
    scheduler: clock,
    service: 'ifconfig.co',
    url: 'https://ifconfig.co/port/',
    minIntervalSeconds,
  });
  const request = {
    target,
    externalPort: 40000,
    internalPort: 8080,
    protocol: 'TCP' as const,
  };
  return { clock, transport, listeners, checker, request };
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return { status, headers, body: JSON.stringify(body) };
}

describe('EchoIpReachabilityChecker', () => {
  it('reports a reachable port, bound to the interface, with a listener open meanwhile', async () => {
    const { transport, listeners, checker, request } = setup();
    transport.httpHandler = () => {
      expect(listeners.opened).toEqual([{ address: '192.168.1.20', port: 8080 }]);
      expect(listeners.closed).toBe(0);
      return json({ ip: '203.0.113.5', port: 40000, reachable: true });
    };
    const result = await checker.check(request);
    expect(result).toMatchObject({
      service: 'ifconfig.co',
      protocol: 'TCP',
      externalPort: 40000,
      outcome: 'reachable',
      seenAddress: '203.0.113.5',
    });
    expect(transport.httpRequests[0]).toMatchObject({
      method: 'GET',
      url: 'https://ifconfig.co/port/40000',
      localAddress: '192.168.1.20',
    });
    expect(transport.httpRequests[0]?.headers?.['accept']).toBe('application/json');
    expect(listeners.closed).toBe(1);
  });

  it('reports unreachable, with or without a status', async () => {
    const plain = setup();
    plain.transport.queueHttpResponse(json({ ip: 'x', port: 40000, reachable: false }));
    const without = await plain.checker.check(plain.request);
    expect(without.outcome).toBe('unreachable');
    expect(without.detail).toBeUndefined();
    const withStatus = setup();
    withStatus.transport.queueHttpResponse(
      json({ ip: 'x', port: 40000, reachable: false, status: 'refused' }),
    );
    expect((await withStatus.checker.check(withStatus.request)).detail).toBe('refused');
  });

  it('spaces requests by the interval on the fake clock', async () => {
    const { clock, transport, checker, request } = setup(60);
    transport.httpHandler = () => json({ ip: 'x', port: 1, reachable: true });
    await checker.check(request);
    let done = false;
    const second = checker.check(request).then(() => {
      done = true;
    });
    await clock.advanceMsAsync(59_000);
    expect(done).toBe(false);
    await clock.advanceMsAsync(1_000);
    await second;
    expect(transport.httpRequests).toHaveLength(2);
  });

  it('waits out HTTP 429 and tries again, then gives up', async () => {
    const { clock, transport, listeners, checker, request } = setup(10);
    transport.queueHttpResponse(json({}, 429));
    transport.queueHttpResponse(json({ ip: 'x', port: 1, reachable: true }));
    const pending = checker.check(request);
    await clock.advanceMsAsync(10_000);
    expect((await pending).outcome).toBe('reachable');

    const again = setup(1);
    again.transport.httpHandler = () => json({}, 429);
    const failing = again.checker.check(again.request).catch((error: unknown) => error);
    await again.clock.advanceMsAsync(5_000);
    expect(await failing).toMatchObject({ code: PortMappingErrorCode.INVALID_RESPONSE });
    expect(again.listeners.closed).toBe(1);
    expect(listeners.closed).toBe(1);
  });

  it.each([
    ['not json', { status: 200, headers: {}, body: '<html>' }],
    ['missing field', json({ ip: 'x' })],
    ['not an object', { status: 200, headers: {}, body: '5' }],
    ['server error', json({}, 500)],
  ])('treats %s as an invalid answer, never as unreachable', async (_name, response) => {
    const { transport, listeners, checker, request } = setup();
    transport.queueHttpResponse(response);
    await expect(checker.check(request)).rejects.toMatchObject({
      code: PortMappingErrorCode.INVALID_RESPONSE,
    });
    expect(listeners.closed).toBe(1);
  });

  it('does not check UDP and sends nothing', async () => {
    const { transport, listeners, checker, request } = setup();
    const result = await checker.check({ ...request, protocol: 'UDP' });
    expect(result.outcome).toBe('not-checked');
    expect(transport.httpRequests).toHaveLength(0);
    expect(listeners.opened).toHaveLength(0);
  });

  it('refuses a port that is in use and sends nothing', async () => {
    const { transport, listeners, checker, request } = setup();
    listeners.failWith = new PortMappingError(PortMappingErrorCode.PORT_IN_USE, 'busy');
    await expect(checker.check(request)).rejects.toMatchObject({
      code: PortMappingErrorCode.PORT_IN_USE,
    });
    expect(transport.httpRequests).toHaveLength(0);
  });

  it('closes the listener when the transport fails or the check is aborted', async () => {
    const { transport, listeners, checker, request } = setup();
    transport.queueHttpResponse(new Error('timeout'));
    await expect(checker.check(request)).rejects.toThrow('timeout');
    expect(listeners.closed).toBe(1);
    const controller = new AbortController();
    controller.abort();
    await expect(checker.check({ ...request, signal: controller.signal })).rejects.toMatchObject({
      code: PortMappingErrorCode.ABORTED,
    });
    expect(listeners.closed).toBe(2);
  });

  it('rejects a negative interval', () => {
    expect(() => setup(-1)).toThrow(PortMappingError);
  });
});

describe('reachability in reports', () => {
  it('attaches the stored result and redacts the address the service saw', () => {
    const clock = new FakeClock(0);
    const collector = new DiagnosticsCollector({ clock });
    collector.setReachability('192.168.1.1', {
      service: 'ifconfig.co',
      checkedAtMs: 5,
      protocol: 'TCP',
      externalPort: 40000,
      outcome: 'reachable',
      seenAddress: '8.8.4.4',
    });
    const report = buildReport({
      collector,
      clock,
      gateways: [
        {
          gatewayAddress: '192.168.1.1',
          interfaceAddress: '192.168.1.20',
          protocols: [],
          hints: [],
        },
      ],
    });
    expect(report.gateways[0]?.reachability?.outcome).toBe('reachable');
    expect(report.gateways[0]?.reachability?.seenAddress).toBe('global-1');
    expect(JSON.stringify({ ...report, redaction: 0 })).not.toContain('8.8.4.4');
  });
});

describe('createDiagnostics', () => {
  it('wraps the transport so traffic reaches the collector', async () => {
    const clock = new FakeClock(0);
    const inner = new FakeNetworkTransport();
    const { collector, transport } = createDiagnostics({
      transport: inner,
      clock,
      buffer: { maxEntries: 5 },
    });
    await transport.openUdpSocket({ localAddress: '10.0.0.2' });
    expect(collector.snapshot().entries).toHaveLength(1);
    expect(collector.limits.maxEntries).toBe(5);
  });
});

describe('nodeTcpListenerFactory', () => {
  it('listens, refuses a port in use, and closes', async () => {
    const holder = createServer();
    await new Promise<void>((resolve) => {
      holder.listen({ host: '127.0.0.1', port: 0 }, resolve);
    });
    const address = holder.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    await expect(
      nodeTcpListenerFactory.listen({ address: '127.0.0.1', port }),
    ).rejects.toMatchObject({
      code: PortMappingErrorCode.PORT_IN_USE,
    });
    await new Promise<void>((resolve) => {
      holder.close(() => {
        resolve();
      });
    });
    const listener = await nodeTcpListenerFactory.listen({ address: '127.0.0.1', port });
    await listener.close();
  });
});
