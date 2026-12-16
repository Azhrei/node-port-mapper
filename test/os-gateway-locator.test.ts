import { describe, expect, it } from 'vitest';
import { PortMappingError, PortMappingErrorCode } from '../src/errors/port-mapping-error.js';
import type { CommandRunner } from '../src/gateway/command-runner.js';
import type { InterfaceMap } from '../src/gateway/interface-table.js';
import { OsGatewayLocator } from '../src/gateway/os-gateway-locator.js';
import { FakeFileApi } from './doubles/fake-file-api.js';

const NETWORK: InterfaceMap = {
  lo: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', internal: true }],
  eth0: [
    { address: '192.168.0.50', netmask: '255.255.255.0', family: 'IPv4', internal: false },
    { address: '2001:db8::50', family: 'IPv6', internal: false },
    { address: 'fe80::50', family: 'IPv6', internal: false, scopeid: 2 },
  ],
  wlan0: [{ address: '192.168.1.60', netmask: '255.255.255.0', family: 'IPv4', internal: false }],
};

class FakeRunner implements CommandRunner {
  readonly calls: string[] = [];
  constructor(private readonly output: string | Error) {}
  run(command: string, args: readonly string[]): Promise<string> {
    this.calls.push([command, ...args].join(' '));
    return this.output instanceof Error
      ? Promise.reject(this.output)
      : Promise.resolve(this.output);
  }
}

const ROUTE_V4 = `Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask
wlan0\t00000000\t0101A8C0\t0003\t0\t0\t600\t00000000
eth0\t00000000\t0100A8C0\t0003\t0\t0\t100\t00000000`;

async function rejection(promise: Promise<unknown>): Promise<PortMappingError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof PortMappingError) {
      return error;
    }
    throw error;
  }
  throw new Error('expected a rejection');
}

function linux(text: string | undefined, extra = {}): OsGatewayLocator {
  const files = new FakeFileApi();
  if (text !== undefined) {
    files.files.set('/proc/net/route', text);
    files.files.set(
      '/proc/net/ipv6_route',
      `${'0'.repeat(32)} 00 ${'0'.repeat(32)} 00 fe800000000000000000000000000001 00000064 1 0 00000003 eth0`,
    );
  }
  return new OsGatewayLocator({
    platform: 'linux',
    files,
    interfaces: () => NETWORK,
    endianness: 'LE',
    ...extra,
  });
}

describe('OsGatewayLocator on Linux', () => {
  it('returns the lowest metric default route and its interface address', async () => {
    expect(await linux(ROUTE_V4).locate()).toEqual({
      interfaceAddress: '192.168.0.50',
      gatewayAddress: '192.168.0.1',
    });
  });

  it('finds the IPv6 default route and adds the zone to a link local gateway', async () => {
    expect(await linux(ROUTE_V4, { family: 6 }).locate()).toEqual({
      interfaceAddress: '2001:db8::50',
      gatewayAddress: 'fe80::1%eth0',
    });
  });

  it('honors interfaceName', async () => {
    expect(await linux(ROUTE_V4, { interfaceName: 'wlan0' }).locate()).toEqual({
      interfaceAddress: '192.168.1.60',
      gatewayAddress: '192.168.1.1',
    });
    const error = await rejection(linux(ROUTE_V4, { interfaceName: 'eth9' }).locate());
    expect(error.code).toBe(PortMappingErrorCode.GATEWAY_NOT_FOUND);
    expect(error.message).toContain('eth9');
  });

  it('tries the next route when the best interface has no usable address', async () => {
    const interfaces: InterfaceMap = { eth0: [], wlan0: NETWORK['wlan0'] };
    const locator = linux(ROUTE_V4, { interfaces: () => interfaces });
    expect((await locator.locate()).interfaceAddress).toBe('192.168.1.60');
  });

  it('rejects when there is no default route', async () => {
    const error = await rejection(linux('Iface\tDestination\n').locate());
    expect(error.code).toBe(PortMappingErrorCode.GATEWAY_NOT_FOUND);
    expect(error.message).toContain('no IPv4 default route');
  });

  it('rejects when the route file is missing', async () => {
    const error = await rejection(linux(undefined).locate());
    expect(error.code).toBe(PortMappingErrorCode.GATEWAY_NOT_FOUND);
  });

  it('rejects when no interface has an address', async () => {
    const error = await rejection(linux(ROUTE_V4, { interfaces: () => ({}) }).locate());
    expect(error.code).toBe(PortMappingErrorCode.GATEWAY_NOT_FOUND);
    expect(error.message).toContain('no usable IPv4 default route');
  });

  it('wraps a read failure with its cause', async () => {
    const files = new FakeFileApi();
    files.failNext.add('readText');
    const locator = new OsGatewayLocator({ platform: 'linux', files, interfaces: () => NETWORK });
    const error = await rejection(locator.locate());
    expect(error.code).toBe(PortMappingErrorCode.GATEWAY_NOT_FOUND);
    expect(error.cause).toBeInstanceOf(Error);
  });
});

describe('OsGatewayLocator on macOS', () => {
  it('runs netstat and picks the interface address', async () => {
    const runner = new FakeRunner(
      'default            192.168.1.1        UGScg             wlan0\n',
    );
    const locator = new OsGatewayLocator({
      platform: 'darwin',
      runner,
      interfaces: () => NETWORK,
    });
    expect(await locator.locate()).toEqual({
      interfaceAddress: '192.168.1.60',
      gatewayAddress: '192.168.1.1',
    });
    expect(runner.calls).toEqual(['netstat -rn -f inet']);
  });

  it('asks for inet6 when the family is 6', async () => {
    const runner = new FakeRunner('default  fe80::1%eth0  UGcg  eth0\n');
    const locator = new OsGatewayLocator({
      platform: 'darwin',
      runner,
      family: 6,
      interfaces: () => NETWORK,
    });
    expect((await locator.locate()).gatewayAddress).toBe('fe80::1%eth0');
    expect(runner.calls).toEqual(['netstat -rn -f inet6']);
  });
});

describe('OsGatewayLocator on Windows', () => {
  it('uses the interface address from the route row', async () => {
    const runner = new FakeRunner(
      '  0.0.0.0          0.0.0.0      192.168.1.1    192.168.1.60     25\n',
    );
    const locator = new OsGatewayLocator({ platform: 'win32', runner, interfaces: () => ({}) });
    expect(await locator.locate()).toEqual({
      interfaceAddress: '192.168.1.60',
      gatewayAddress: '192.168.1.1',
    });
    expect(runner.calls).toEqual(['route print -4']);
  });

  it('finds the interface of an IPv6 route by its index', async () => {
    const runner = new FakeRunner(' 2    281 ::/0                     fe80::1\n');
    const locator = new OsGatewayLocator({
      platform: 'win32',
      runner,
      family: 6,
      interfaces: () => NETWORK,
    });
    expect(await locator.locate()).toEqual({
      interfaceAddress: '2001:db8::50',
      gatewayAddress: 'fe80::1%eth0',
    });
  });

  it('skips an IPv6 route whose interface index is unknown', async () => {
    const runner = new FakeRunner(' 99    281 ::/0                     fe80::1\n');
    const locator = new OsGatewayLocator({
      platform: 'win32',
      runner,
      family: 6,
      interfaces: () => NETWORK,
    });
    expect((await rejection(locator.locate())).code).toBe(PortMappingErrorCode.GATEWAY_NOT_FOUND);
  });

  it('honors interfaceName by matching the row address to an interface', async () => {
    const runner = new FakeRunner(
      '  0.0.0.0  0.0.0.0  192.168.0.1  192.168.0.50  5\n  0.0.0.0  0.0.0.0  192.168.1.1  192.168.1.60  25\n',
    );
    const locator = new OsGatewayLocator({
      platform: 'win32',
      runner,
      interfaceName: 'wlan0',
      interfaces: () => NETWORK,
    });
    expect((await locator.locate()).gatewayAddress).toBe('192.168.1.1');
  });

  it('reports a command that cannot run', async () => {
    const runner = new FakeRunner(new Error('spawn route ENOENT'));
    const locator = new OsGatewayLocator({ platform: 'win32', runner, interfaces: () => ({}) });
    const error = await rejection(locator.locate());
    expect(error.code).toBe(PortMappingErrorCode.GATEWAY_NOT_FOUND);
    expect(error.cause).toBeInstanceOf(Error);
  });

  it('lets an abort from the runner through unchanged', async () => {
    const aborted = new PortMappingError(PortMappingErrorCode.ABORTED, 'stopped');
    const locator = new OsGatewayLocator({
      platform: 'win32',
      runner: new FakeRunner(aborted),
      interfaces: () => ({}),
    });
    expect(await rejection(locator.locate())).toBe(aborted);
  });
});

describe('OsGatewayLocator in general', () => {
  it('rejects an unsupported platform', async () => {
    const locator = new OsGatewayLocator({ platform: 'aix', interfaces: () => NETWORK });
    const error = await rejection(locator.locate());
    expect(error.code).toBe(PortMappingErrorCode.GATEWAY_NOT_FOUND);
    expect(error.message).toContain('aix');
  });

  it('rejects at once when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const error = await rejection(linux(ROUTE_V4).locate({ signal: controller.signal }));
    expect(error.code).toBe(PortMappingErrorCode.ABORTED);
  });

  it('rejects a bad family', () => {
    expect(() => new OsGatewayLocator({ family: 5 as 4 })).toThrow(PortMappingError);
  });

  it('works with the real operating system defaults without throwing a TypeError', async () => {
    try {
      const target = await new OsGatewayLocator().locate();
      expect(typeof target.gatewayAddress).toBe('string');
    } catch (error) {
      expect(error).toBeInstanceOf(PortMappingError);
    }
  });
});

describe('OsGatewayLocator.locateAll', () => {
  it('lists every usable default route, lowest metric first', async () => {
    const all = await linux(ROUTE_V4).locateAll();
    expect(all).toEqual([
      { interfaceAddress: '192.168.0.50', gatewayAddress: '192.168.0.1' },
      { interfaceAddress: '192.168.1.60', gatewayAddress: '192.168.1.1' },
    ]);
  });

  it('lists a route once and rejects when there is none', async () => {
    const twice = `${ROUTE_V4}\n${ROUTE_V4.split('\n')[2] ?? ''}`;
    expect(await linux(twice).locateAll()).toHaveLength(2);
    const error = await rejection(linux('Iface\tDestination\n').locateAll());
    expect(error.code).toBe(PortMappingErrorCode.GATEWAY_NOT_FOUND);
  });

  it('locate still returns the best one', async () => {
    expect((await linux(ROUTE_V4).locate()).gatewayAddress).toBe('192.168.0.1');
  });
});
