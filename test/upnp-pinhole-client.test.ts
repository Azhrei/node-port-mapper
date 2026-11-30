import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  PortMappingError,
  UpnpPinholeClient,
  type GatewayTarget,
  type HttpRequest,
  type HttpResponse,
  type MappingRequest,
  type PortMapping,
  type ProtocolClient,
} from '../src/index.js';
import { FakeClock } from './doubles/fake-clock.js';
import { FakeNetworkTransport } from './doubles/fake-network-transport.js';
import {
  FIREWALL_1,
  firewallDescription,
  searchResponse,
  soapFault,
  soapOk,
} from './doubles/upnp-fixtures.js';

const GATEWAY = 'fe80::1%eth0';
const INTERFACE = '2001:db8::50';
const LOCATION = 'http://[fe80::1]:5000/rootDesc.xml';
const CONTROL = 'http://[fe80::1]:5000/ctl/IPv6Fw';
const START_MS = 1_000_000;

const target: GatewayTarget = { interfaceAddress: INTERFACE, gatewayAddress: GATEWAY };
const request: MappingRequest = {
  internalPort: 8080,
  protocol: 'TCP',
  lifetimeSeconds: 3600,
  description: 'web',
};

type Handler = (action: string, args: Record<string, string>) => string | undefined;

function actionOf(req: HttpRequest): string {
  return (req.headers?.['SOAPACTION'] ?? '').replace(/"/g, '').split('#')[1] ?? '';
}

function argsOf(body: string): Record<string, string> {
  const args: Record<string, string> = {};
  for (const match of body.matchAll(/<(\w+)>([^<]*)<\/\1>/g)) {
    args[match[1] ?? ''] = match[2] ?? '';
  }
  return args;
}

/** A gateway that allows pinholes, with overrides per action. */
function cooperative(overrides: Record<string, string | undefined> = {}): Handler {
  return (action) => {
    if (action in overrides) {
      return overrides[action];
    }
    switch (action) {
      case 'GetFirewallStatus':
        return soapOk(FIREWALL_1, action, { FirewallEnabled: '1', InboundPinholeAllowed: '1' });
      case 'AddPinhole':
        return soapOk(FIREWALL_1, action, { UniqueID: '17' });
      case 'CheckPinholeWorking':
        return soapOk(FIREWALL_1, action, { IsWorking: '1' });
      default:
        return soapOk(FIREWALL_1, action);
    }
  };
}

function setup(options: { readonly soap?: Handler; readonly description?: string } = {}) {
  const clock = new FakeClock(START_MS);
  const transport = new FakeNetworkTransport();
  const client = new UpnpPinholeClient({ transport, clock, scheduler: clock });
  const calls: { action: string; args: Record<string, string>; request: HttpRequest }[] = [];
  const gets: HttpRequest[] = [];
  const handler = options.soap ?? cooperative();

  transport.onUdpSend = (datagram, socket) => {
    if (
      new TextDecoder().decode(datagram.data).startsWith('M-SEARCH') &&
      datagram.address === GATEWAY
    ) {
      socket.receive({
        data: searchResponse({ location: LOCATION }),
        address: GATEWAY,
        port: 1900,
      });
    }
  };
  transport.httpHandler = (req): HttpResponse => {
    if (req.method === 'GET') {
      gets.push(req);
      return { status: 200, headers: {}, body: options.description ?? firewallDescription() };
    }
    const action = actionOf(req);
    const args = argsOf(req.body ?? '');
    calls.push({ action, args, request: req });
    const body = handler(action, args) ?? soapFault(501, 'failed');
    return { status: body.includes('<s:Fault>') ? 500 : 200, headers: {}, body };
  };
  return { clock, transport, client, calls, gets };
}

async function added(
  env = setup(),
  req: MappingRequest = request,
): Promise<{
  env: ReturnType<typeof setup>;
  mapping: PortMapping;
}> {
  return { env, mapping: await env.client.addMapping(target, req) };
}

describe('UpnpPinholeClient types', () => {
  it('satisfies ProtocolClient and identifies itself as upnp', () => {
    expectTypeOf<UpnpPinholeClient>().toExtend<ProtocolClient>();
    expect(setup().client.natProtocol).toBe('upnp');
  });
});

describe('UpnpPinholeClient.probe', () => {
  it('is true when the firewall is on and pinholes are allowed', async () => {
    const { client, calls, gets, transport } = setup();
    expect(await client.probe(target)).toBe(true);
    expect(calls.map((call) => call.action)).toEqual(['GetFirewallStatus']);
    expect(gets[0]?.url).toBe(LOCATION);
    expect(gets[0]?.zoneId).toBe('eth0');
    expect(gets[0]?.localAddress).toBe(INTERFACE);
    expect(transport.sockets.every((socket) => socket.closed)).toBe(true);
  });

  it('searches by unicast only, without a zone in the HOST header', async () => {
    const { client, transport } = setup();
    await client.probe(target);
    const sent = transport.sockets.flatMap((socket) => socket.sent);
    expect(sent.every((datagram) => datagram.address === GATEWAY)).toBe(true);
    expect(new TextDecoder().decode(sent[0]?.data)).toContain('HOST: [fe80::1]:1900');
    expect(transport.socketOptions[0]?.multicastTtl).toBeUndefined();
  });

  it('is false when the firewall is off or forbids pinholes', async () => {
    for (const status of [
      { FirewallEnabled: '0', InboundPinholeAllowed: '1' },
      { FirewallEnabled: '1', InboundPinholeAllowed: '0' },
    ]) {
      const env = setup({
        soap: cooperative({ GetFirewallStatus: soapOk(FIREWALL_1, 'GetFirewallStatus', status) }),
      });
      expect(await env.client.probe(target)).toBe(false);
    }
  });

  it('is false for a bad status, a fault, and a description without the service', async () => {
    expect(
      await setup({
        soap: cooperative({
          GetFirewallStatus: soapOk(FIREWALL_1, 'GetFirewallStatus', { FirewallEnabled: 'x' }),
        }),
      }).client.probe(target),
    ).toBe(false);
    expect(
      await setup({ soap: cooperative({ GetFirewallStatus: soapFault(501) }) }).client.probe(
        target,
      ),
    ).toBe(false);
    const noService = setup({
      description: firewallDescription().replace(FIREWALL_1, 'urn:x:service:Other:1'),
    });
    expect(await noService.client.probe(target)).toBe(false);
  });

  it('is false for an IPv4 target and for silence', async () => {
    const env = setup();
    expect(
      await env.client.probe({ interfaceAddress: '192.168.1.2', gatewayAddress: '192.168.1.1' }),
    ).toBe(false);
    env.transport.onUdpSend = undefined;
    const pending = env.client.probe(target);
    await env.clock.advanceMsAsync(7000);
    expect(await pending).toBe(false);
  });

  it('is false when the gateway points to a description on another host', async () => {
    const env = setup();
    env.transport.onUdpSend = (datagram, socket) => {
      if (datagram.address === GATEWAY) {
        socket.receive({
          data: searchResponse({ location: 'http://[2001:4860::1]:5000/d.xml' }),
          address: GATEWAY,
          port: 1900,
        });
      }
    };
    expect(await env.client.probe(target)).toBe(false);
    expect(env.gets).toEqual([]);
  });
});

describe('UpnpPinholeClient.addMapping', () => {
  it('adds a pinhole to the host with every remote field wildcarded', async () => {
    const { env, mapping } = await added();
    expect(env.calls.map((call) => call.action)).toEqual(['AddPinhole']);
    expect(env.calls[0]?.args).toEqual({
      RemoteHost: '',
      RemotePort: '0',
      InternalClient: INTERFACE,
      InternalPort: '8080',
      Protocol: '6',
      LeaseTime: '3600',
    });
    expect(env.calls[0]?.request.zoneId).toBe('eth0');
    expect(mapping).toEqual({
      id: 'upnp/fe80::1%eth0/tcp/8080'.replace('tcp', 'TCP'),
      natProtocol: 'upnp',
      target,
      protocol: 'TCP',
      internalPort: 8080,
      externalPort: 8080,
      externalAddress: INTERFACE,
      lifetimeSeconds: 3600,
      createdAtMs: START_MS,
      expiresAtMs: START_MS + 3_600_000,
      description: 'web',
      protocolData: {
        kind: 'pinhole',
        uniqueId: '17',
        controlUrl: CONTROL,
        serviceType: FIREWALL_1,
      },
    });
  });

  it('sends the argument order of the service description', async () => {
    const { env } = await added();
    const body = env.calls[0]?.request.body ?? '';
    const names = [...body.matchAll(/<(\w+)>/g)].map((match) => match[1]);
    expect(names).toEqual([
      'RemoteHost',
      'RemotePort',
      'InternalClient',
      'InternalPort',
      'Protocol',
      'LeaseTime',
    ]);
  });

  it('uses protocol number 17 for UDP', async () => {
    const { env } = await added(setup(), { ...request, protocol: 'UDP' });
    expect(env.calls[0]?.args['Protocol']).toBe('17');
  });

  it('clamps the lease to 86400 seconds and reports what it asked for', async () => {
    const { env, mapping } = await added(setup(), { ...request, lifetimeSeconds: 604_800 });
    expect(env.calls[0]?.args['LeaseTime']).toBe('86400');
    expect(mapping.lifetimeSeconds).toBe(86_400);
    expect(mapping.expiresAtMs).toBe(START_MS + 86_400_000);
  });

  it('accepts an external port equal to the internal port and rejects any other', async () => {
    const env = setup();
    await expect(
      env.client.addMapping(target, { ...request, externalPort: 8080 }),
    ).resolves.toBeDefined();
    await expect(
      env.client.addMapping(target, { ...request, externalPort: 9090 }),
    ).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
  });

  it('refuses an interface address that is not global unicast', async () => {
    const env = setup();
    for (const interfaceAddress of ['fe80::50', 'fd00::50', '::1']) {
      await expect(
        env.client.addMapping({ interfaceAddress, gatewayAddress: GATEWAY }, request),
      ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    }
    expect(env.calls).toEqual([]);
  });

  it('refuses invalid requests and IPv4 targets without a network call', async () => {
    const env = setup();
    await expect(
      env.client.addMapping(target, { ...request, internalPort: 0 }),
    ).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
    await expect(
      env.client.addMapping(
        { interfaceAddress: '192.168.1.2', gatewayAddress: '192.168.1.1' },
        request,
      ),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_PROTOCOL' });
    expect(env.transport.sockets).toEqual([]);
  });

  it('rejects a missing or out of range UniqueID', async () => {
    for (const reply of [
      soapOk(FIREWALL_1, 'AddPinhole'),
      soapOk(FIREWALL_1, 'AddPinhole', { UniqueID: '65536' }),
      soapOk(FIREWALL_1, 'AddPinhole', { UniqueID: '-1' }),
    ]) {
      const env = setup({ soap: cooperative({ AddPinhole: reply }) });
      await expect(env.client.addMapping(target, request)).rejects.toMatchObject({
        code: 'INVALID_RESPONSE',
      });
    }
  });

  it('accepts the unique id 0 and 65535', async () => {
    for (const id of ['0', '65535']) {
      const env = setup({
        soap: cooperative({ AddPinhole: soapOk(FIREWALL_1, 'AddPinhole', { UniqueID: id }) }),
      });
      expect((await env.client.addMapping(target, request)).protocolData?.['uniqueId']).toBe(id);
    }
  });

  it('returns the same id on a repeated add that the gateway answers with the same UniqueID', async () => {
    const env = setup();
    const first = await env.client.addMapping(target, request);
    const second = await env.client.addMapping(target, request);
    expect(second.id).toBe(first.id);
    expect(second.protocolData?.['uniqueId']).toBe('17');
  });

  it.each([
    [701, 'QUOTA_EXCEEDED'],
    [702, 'UNSUPPORTED_PROTOCOL'],
    [703, 'UNSUPPORTED_PROTOCOL'],
    [606, 'PERMISSION_DENIED'],
    [705, 'ROUTER_ERROR'],
    [706, 'ROUTER_ERROR'],
    [707, 'ROUTER_ERROR'],
    [708, 'ROUTER_ERROR'],
  ])('maps gateway error %s to %s', async (code, mapped) => {
    const env = setup({ soap: cooperative({ AddPinhole: soapFault(code) }) });
    await expect(env.client.addMapping(target, request)).rejects.toMatchObject({
      code: mapped,
      protocolCode: code,
      natProtocol: 'upnp',
    });
  });

  it('discovers once and then reuses the endpoint', async () => {
    const env = setup();
    await env.client.probe(target);
    const sockets = env.transport.sockets.length;
    await env.client.addMapping(target, request);
    expect(env.transport.sockets.length).toBe(sockets);
  });

  it('closes every socket on failure', async () => {
    const env = setup({ soap: cooperative({ AddPinhole: soapFault(701) }) });
    await expect(env.client.addMapping(target, request)).rejects.toBeInstanceOf(PortMappingError);
    expect(env.transport.sockets.every((socket) => socket.closed)).toBe(true);
  });
});

describe('UpnpPinholeClient.renewMapping', () => {
  it('updates the pinhole with its UniqueID and the lease', async () => {
    const { env, mapping } = await added();
    env.clock.advanceMs(1_000_000);
    const renewed = await env.client.renewMapping(mapping);
    const update = env.calls.find((call) => call.action === 'UpdatePinhole');
    expect(update?.args).toEqual({ UniqueID: '17', NewLeaseTime: '3600' });
    expect(renewed.id).toBe(mapping.id);
    expect(renewed.createdAtMs).toBe(START_MS + 1_000_000);
    expect(renewed.expiresAtMs).toBe(START_MS + 1_000_000 + 3_600_000);
    expect(renewed.protocolData?.['uniqueId']).toBe('17');
  });

  it('adds the pinhole again when the gateway lost it, with the new UniqueID', async () => {
    const env = setup({
      soap: (action, args) =>
        action === 'UpdatePinhole'
          ? soapFault(704)
          : action === 'AddPinhole'
            ? soapOk(FIREWALL_1, action, { UniqueID: '99' })
            : cooperative()(action, args),
    });
    const mapping = await env.client.addMapping(target, request);
    const renewed = await env.client.renewMapping(mapping);
    expect(env.calls.map((call) => call.action)).toEqual([
      'AddPinhole',
      'UpdatePinhole',
      'AddPinhole',
    ]);
    expect(renewed.protocolData?.['uniqueId']).toBe('99');
    expect(renewed.id).toBe(mapping.id);
  });

  it('reports any other failure', async () => {
    const env = setup({
      soap: (action, args) =>
        action === 'UpdatePinhole' ? soapFault(703) : cooperative()(action, args),
    });
    const mapping = await env.client.addMapping(target, request);
    await expect(env.client.renewMapping(mapping)).rejects.toMatchObject({
      code: 'UNSUPPORTED_PROTOCOL',
    });
  });

  it('re-discovers when a stored control URL stops working', async () => {
    const env = setup();
    const { mapping } = await added(env);
    const fresh = new UpnpPinholeClient({
      transport: env.transport,
      clock: env.clock,
      scheduler: env.clock,
    });
    expect((await fresh.renewMapping(mapping)).id).toBe(mapping.id);
    expect(env.gets).toHaveLength(1);
  });

  it('ignores a stored control URL that is not on the gateway', async () => {
    const env = setup();
    const { mapping } = await added(env);
    const evil: PortMapping = {
      ...mapping,
      protocolData: { ...mapping.protocolData, controlUrl: 'http://[2001:4860::1]/ctl' },
    };
    await env.client.renewMapping(evil);
    expect(env.calls.at(-1)?.request.url).toBe(CONTROL);
  });

  it('rejects a mapping that is not a pinhole or has no usable id', async () => {
    const { env, mapping } = await added();
    await expect(env.client.renewMapping({ ...mapping, natProtocol: 'pcp' })).rejects.toMatchObject(
      { code: 'INVALID_ARGUMENT' },
    );
    await expect(
      env.client.renewMapping({ ...mapping, protocolData: { kind: 'x' } }),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(
      env.client.renewMapping({
        ...mapping,
        protocolData: { ...mapping.protocolData, uniqueId: 'abc' },
      }),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(
      env.client.renewMapping({
        ...mapping,
        protocolData: { ...mapping.protocolData, uniqueId: '70000' },
      }),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(
      env.client.renewMapping({
        ...mapping,
        target: { interfaceAddress: '10.0.0.2', gatewayAddress: '10.0.0.1' },
      }),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_PROTOCOL' });
  });
});

describe('UpnpPinholeClient.removeMapping', () => {
  it('deletes the pinhole by UniqueID', async () => {
    const { env, mapping } = await added();
    await env.client.removeMapping(mapping);
    expect(env.calls.at(-1)).toMatchObject({ action: 'DeletePinhole', args: { UniqueID: '17' } });
  });

  it('treats a pinhole that is already gone as removed', async () => {
    const env = setup({
      soap: (action, args) =>
        action === 'DeletePinhole' ? soapFault(704) : cooperative()(action, args),
    });
    const mapping = await env.client.addMapping(target, request);
    await expect(env.client.removeMapping(mapping)).resolves.toBeUndefined();
  });

  it('reports any other failure', async () => {
    const env = setup({
      soap: (action, args) =>
        action === 'DeletePinhole' ? soapFault(606) : cooperative()(action, args),
    });
    const mapping = await env.client.addMapping(target, request);
    await expect(env.client.removeMapping(mapping)).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
    });
  });
});

describe('UpnpPinholeClient.getFirewallStatus and checkPinholeWorking', () => {
  it('reads the firewall status', async () => {
    expect(await setup().client.getFirewallStatus(target)).toEqual({
      firewallEnabled: true,
      inboundPinholeAllowed: true,
    });
  });

  it('rejects a status that cannot be read, and IPv4 targets', async () => {
    const bad = setup({
      soap: cooperative({ GetFirewallStatus: soapOk(FIREWALL_1, 'GetFirewallStatus') }),
    });
    await expect(bad.client.getFirewallStatus(target)).rejects.toMatchObject({
      code: 'INVALID_RESPONSE',
    });
    await expect(
      setup().client.getFirewallStatus({
        interfaceAddress: '10.0.0.2',
        gatewayAddress: '10.0.0.1',
      }),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_PROTOCOL' });
  });

  it('reports whether the pinhole works', async () => {
    const { env, mapping } = await added();
    expect(await env.client.checkPinholeWorking(mapping)).toBe(true);
    const off = setup({
      soap: cooperative({
        CheckPinholeWorking: soapOk(FIREWALL_1, 'CheckPinholeWorking', { IsWorking: '0' }),
      }),
    });
    expect(await off.client.checkPinholeWorking(await off.client.addMapping(target, request))).toBe(
      false,
    );
  });

  it('treats error 709 as not working, and other faults as errors', async () => {
    const none = setup({ soap: cooperative({ CheckPinholeWorking: soapFault(709) }) });
    expect(
      await none.client.checkPinholeWorking(await none.client.addMapping(target, request)),
    ).toBe(false);
    const missing = setup({ soap: cooperative({ CheckPinholeWorking: soapFault(401) }) });
    await expect(
      missing.client.checkPinholeWorking(await missing.client.addMapping(target, request)),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_PROTOCOL' });
    const garbled = setup({
      soap: cooperative({
        CheckPinholeWorking: soapOk(FIREWALL_1, 'CheckPinholeWorking', { IsWorking: 'maybe' }),
      }),
    });
    await expect(
      garbled.client.checkPinholeWorking(await garbled.client.addMapping(target, request)),
    ).rejects.toMatchObject({ code: 'INVALID_RESPONSE' });
  });
});

describe('UpnpPinholeClient with a global gateway address', () => {
  it('accepts a description URL on a global address of the same /64', async () => {
    const env = setup();
    env.transport.onUdpSend = (datagram, socket) => {
      if (datagram.address === GATEWAY) {
        socket.receive({
          data: searchResponse({ location: 'http://[2001:db8::1]:5000/rootDesc.xml' }),
          address: 'FE80::1%eth0',
          port: 1900,
        });
      }
    };
    env.transport.httpHandler = ((inner) => (req: HttpRequest) => {
      if (req.method === 'GET') {
        return {
          status: 200,
          headers: {},
          body: firewallDescription('http://[2001:db8::1]:5000/ctl/IPv6Fw'),
        };
      }
      return inner?.(req);
    })(env.transport.httpHandler);
    expect(await env.client.probe(target)).toBe(true);
  });

  it('works with a plain global gateway address and no zone', async () => {
    const globalTarget: GatewayTarget = {
      interfaceAddress: INTERFACE,
      gatewayAddress: '2001:db8::1',
    };
    const env = setup();
    env.transport.onUdpSend = (datagram, socket) => {
      if (datagram.address === '2001:db8::1') {
        socket.receive({
          data: searchResponse({ location: 'http://[2001:db8::1]:5000/rootDesc.xml' }),
          address: '2001:db8::1',
          port: 1900,
        });
      }
    };
    const mapping = await env.client.addMapping(globalTarget, request);
    expect(mapping.id).toBe('upnp/2001:db8::1/TCP/8080');
    expect(env.calls[0]?.request.zoneId).toBeUndefined();
  });
});
