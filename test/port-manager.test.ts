import { describe, expect, it } from 'vitest';
import {
  InMemoryMementoStore,
  PortManager,
  PortMappingError,
  StaticGatewayLocator,
  parseMemento,
  type MappingMemento,
  type MappingRequest,
  type PortManagerEvent,
  type PortManagerOptions,
  type PortMapping,
} from '../src/index.js';
import { deferred } from './doubles/deferred.js';
import { FakeClock } from './doubles/fake-clock.js';
import { FakeProtocolClient, grant, regrant } from './doubles/fake-protocol-client.js';
import { FakeRandomSource } from './doubles/fake-random-source.js';

const START_MS = 1_000_000;
const target = { interfaceAddress: '192.168.1.20', gatewayAddress: '192.168.1.1' };
const request: MappingRequest = {
  internalPort: 8080,
  protocol: 'TCP',
  lifetimeSeconds: 1000,
  description: 'my app',
};

function setup(
  options: Partial<PortManagerOptions> & {
    withStore?: boolean;
    protocols?: PortManagerOptions['protocols'];
  } = {},
) {
  const clock = new FakeClock(START_MS);
  const random = new FakeRandomSource();
  const pcp = new FakeProtocolClient('pcp', clock);
  const pmp = new FakeProtocolClient('nat-pmp', clock);
  const upnp = new FakeProtocolClient('upnp', clock);
  const store = options.withStore === true ? new InMemoryMementoStore() : undefined;
  const rest = { ...options };
  delete rest.withStore;
  const manager = new PortManager({
    transport: {} as never,
    clock,
    scheduler: clock,
    random,
    locator: new StaticGatewayLocator(target),
    clients: [pcp, pmp, upnp],
    ...(store === undefined ? {} : { store }),
    ...rest,
  });
  const events: PortManagerEvent[] = [];
  manager.subscribe((event) => events.push(event));
  const types = (): string[] => events.map((event) => event.type);
  const only = <T extends PortManagerEvent['type']>(
    type: T,
  ): Extract<PortManagerEvent, { type: T }>[] =>
    events.filter((event): event is Extract<PortManagerEvent, { type: T }> => event.type === type);
  return { clock, random, pcp, pmp, upnp, store, manager, events, types, only };
}

/** A manager that has started and chosen NAT-PMP, with PCP not answering. */
async function started(options: Parameters<typeof setup>[0] = {}) {
  const context = setup(options);
  context.pcp.probeHandler = () => Promise.resolve(false);
  await context.manager.start();
  return context;
}

describe('PortManager construction', () => {
  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])(
    'rejects minRenewGapSeconds %s',
    (value) => {
      expect(() => setup({ minRenewGapSeconds: value })).toThrow(/minRenewGapSeconds/);
    },
  );

  it('rejects an empty protocol list and a list with no client', () => {
    expect(() => setup({ protocols: [] })).toThrow(/protocols/);
    const clock = new FakeClock(0);
    expect(
      () =>
        new PortManager({
          transport: {} as never,
          clock,
          scheduler: clock,
          random: new FakeRandomSource(),
          locator: new StaticGatewayLocator(target),
          clients: [new FakeProtocolClient('pcp', clock)],
          protocols: ['upnp'],
        }),
    ).toThrow(/none of the requested/);
  });

  it('builds the three real clients by default', async () => {
    const clock = new FakeClock(0);
    const manager = new PortManager({
      transport: {
        openUdpSocket: () => Promise.reject(new PortMappingError('NETWORK_ERROR', 'down')),
        httpRequest: () => Promise.reject(new PortMappingError('NETWORK_ERROR', 'down')),
      },
      clock,
      scheduler: clock,
      random: new FakeRandomSource(),
      locator: new StaticGatewayLocator(target),
    });

    // Every real client probes and fails locally, which proves all three were built.
    await expect(manager.start()).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
  });
});

describe('PortManager.start', () => {
  it('selects the highest priority protocol that answers and reports it', async () => {
    const { manager, pcp, pmp, types, only } = setup();
    pcp.probeHandler = () => Promise.resolve(false);

    const result = await manager.start();

    expect(result.selected).toBe('nat-pmp');
    expect(result.target).toEqual(target);
    expect(result.answered[0]).toBe('nat-pmp');
    expect(pmp.calls).toContain('probe');
    expect(types()).toEqual(['protocol-selected']);
    expect(only('protocol-selected')[0]).toMatchObject({ selected: 'nat-pmp' });
  });

  it('prefers PCP when it answers', async () => {
    const { manager } = setup();

    await expect(manager.start()).resolves.toMatchObject({ selected: 'pcp' });
  });

  it('honors the order of the protocols option, and restricts the set', async () => {
    const { manager, pcp, upnp } = setup({ protocols: ['upnp', 'pcp'] });

    const result = await manager.start();

    expect(result.selected).toBe('upnp');
    expect(pcp.calls).toEqual(['probe']);
    expect(upnp.calls).toEqual(['probe']);
  });

  it('never probes a protocol that is not enabled', async () => {
    const { manager, pcp, pmp } = setup({ protocols: ['nat-pmp'] });

    await manager.start();

    expect(pcp.calls).toEqual([]);
    expect(pmp.calls).toEqual(['probe']);
  });

  it('rejects UNSUPPORTED_PROTOCOL when nothing answers', async () => {
    const { manager, pcp, pmp, upnp } = setup();
    for (const client of [pcp, pmp, upnp]) {
      client.probeHandler = () => Promise.resolve(false);
    }

    await expect(manager.start()).rejects.toMatchObject({ code: 'UNSUPPORTED_PROTOCOL' });
  });

  it('fails when a probe rejects', async () => {
    const { manager, pcp } = setup();
    pcp.probeHandler = () => Promise.reject(new PortMappingError('NETWORK_ERROR', 'no socket'));

    await expect(manager.start()).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
  });

  it('fails when the locator fails', async () => {
    const { manager } = setup({
      locator: { locate: () => Promise.reject(new Error('no route')) },
    });

    await expect(manager.start()).rejects.toThrow('no route');
  });

  it('needs a store for recovery', async () => {
    const { manager } = setup();

    await expect(manager.start({ recovery: {} })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
  });

  it('can be called again to reselect, keeping mappings', async () => {
    const { manager, pcp } = await started();
    await manager.addMapping(request);

    pcp.probeHandler = () => Promise.resolve(true);
    const second = await manager.start();

    expect(second.selected).toBe('pcp');
    expect(manager.getMappings()).toHaveLength(1);
  });

  it('rejects when aborted', async () => {
    const { manager, pcp } = setup();
    pcp.probeHandler = (_target, options) =>
      new Promise<boolean>((_resolve, reject) => {
        options?.signal?.addEventListener('abort', () => {
          reject(new PortMappingError('ABORTED', 'aborted'));
        });
      });
    const controller = new AbortController();
    const outcome = manager.start({ signal: controller.signal });

    await Promise.resolve();
    controller.abort();

    await expect(outcome).rejects.toMatchObject({ code: 'ABORTED' });
  });
});

describe('PortManager.addMapping', () => {
  it('needs start first', async () => {
    const { manager } = setup();

    await expect(manager.addMapping(request)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('validates the request before calling any client', async () => {
    const { manager, pmp } = await started();

    await expect(manager.addMapping({ ...request, internalPort: 0 })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
    expect(pmp.adds).toHaveLength(0);
  });

  it('uses the selected protocol, tracks the mapping, and emits mapping-added', async () => {
    const { manager, pmp, pcp, types, only } = await started();

    const mapping = await manager.addMapping(request);

    expect(pmp.adds).toHaveLength(1);
    expect(pmp.adds[0]?.target).toEqual(target);
    expect(pcp.adds).toHaveLength(0);
    expect(manager.getMappings()).toEqual([mapping]);
    expect(types()).toEqual(['protocol-selected', 'mapping-added']);
    expect(only('mapping-added')[0]?.mapping).toBe(mapping);
  });

  it('tries the next protocol that answered when the first says UNSUPPORTED_PROTOCOL', async () => {
    const { manager, pmp, upnp } = await started();
    pmp.addHandler = () =>
      Promise.reject(new PortMappingError('UNSUPPORTED_PROTOCOL', 'no UDP here'));

    const mapping = await manager.addMapping(request);

    expect(mapping.natProtocol).toBe('upnp');
    expect(upnp.adds).toHaveLength(1);
  });

  it('fails with the last UNSUPPORTED_PROTOCOL when every protocol refuses', async () => {
    const { manager, pmp, upnp } = await started();
    pmp.addHandler = () => Promise.reject(new PortMappingError('UNSUPPORTED_PROTOCOL', 'first'));
    upnp.addHandler = () => Promise.reject(new PortMappingError('UNSUPPORTED_PROTOCOL', 'second'));

    await expect(manager.addMapping(request)).rejects.toThrow('second');
    expect(manager.getMappings()).toEqual([]);
  });

  it.each(['NETWORK_TIMEOUT', 'QUOTA_EXCEEDED', 'PORT_IN_USE', 'ROUTER_ERROR'] as const)(
    'does not fall back after %s',
    async (code) => {
      const { manager, pmp, upnp } = await started();
      pmp.addHandler = () => Promise.reject(new PortMappingError(code, 'nope'));

      await expect(manager.addMapping(request)).rejects.toMatchObject({ code });
      expect(upnp.adds).toHaveLength(0);
    },
  );

  it('rejects a second mapping for the same protocol and internal port', async () => {
    const { manager } = await started();
    await manager.addMapping(request);

    await expect(manager.addMapping({ ...request, externalPort: 9000 })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
    await expect(manager.addMapping({ ...request, protocol: 'UDP' })).resolves.toBeDefined();
  });

  it('rejects a duplicate while the first request is still in flight', async () => {
    const { manager, pmp } = await started();
    const gate = deferred<PortMapping>();
    pmp.addHandler = () => gate.promise;
    const first = manager.addMapping(request);

    await expect(manager.addMapping(request)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });

    gate.resolve(grant(new FakeClock(START_MS), 'nat-pmp', target, request));
    await first;
  });

  it('frees the slot after a failure', async () => {
    const { manager, pmp } = await started();
    pmp.addHandler = () => Promise.reject(new PortMappingError('ROUTER_ERROR', 'once'));
    await expect(manager.addMapping(request)).rejects.toThrow('once');
    pmp.addHandler = (t, r) => Promise.resolve(grant(new FakeClock(START_MS), 'nat-pmp', t, r));

    await expect(manager.addMapping(request)).resolves.toBeDefined();
  });

  it('holds down a request that failed with retryAfterSeconds, then allows it again', async () => {
    const { manager, pmp, clock } = await started();
    pmp.addHandler = () =>
      Promise.reject(new PortMappingError('QUOTA_EXCEEDED', 'full', { retryAfterSeconds: 60 }));
    await expect(manager.addMapping(request)).rejects.toThrow('full');
    pmp.calls.length = 0;

    const held = await manager.addMapping(request).catch((error: unknown) => error);

    expect(held).toMatchObject({ code: 'QUOTA_EXCEEDED', retryAfterSeconds: 60 });
    expect(pmp.calls).toEqual([]);
    clock.advanceMs(30_000);
    await expect(manager.addMapping(request)).rejects.toMatchObject({ retryAfterSeconds: 30 });
    expect(pmp.calls).toEqual([]);

    clock.advanceMs(30_000);
    pmp.addHandler = (t, r) => Promise.resolve(grant(clock, 'nat-pmp', t, r));
    await expect(manager.addMapping(request)).resolves.toBeDefined();
  });

  it('rejects with ABORTED and does not keep a mapping granted after the caller aborted', async () => {
    const { manager, pmp, clock } = await started();
    const gate = deferred<PortMapping>();
    pmp.addHandler = () => gate.promise;
    const controller = new AbortController();
    const outcome = manager.addMapping(request, { signal: controller.signal });

    controller.abort();
    gate.resolve(grant(clock, 'nat-pmp', target, request));

    await expect(outcome).rejects.toMatchObject({ code: 'ABORTED' });
    expect(manager.getMappings()).toEqual([]);
    expect(pmp.removes).toHaveLength(1);
    expect(clock.pendingTimerCount).toBe(0);
  });
});

describe('PortManager.removeMapping', () => {
  it('removes through the client, cancels the timer, and emits mapping-removed', async () => {
    const { manager, pmp, clock, types } = await started();
    const mapping = await manager.addMapping(request);
    expect(clock.pendingTimerCount).toBe(1);

    await manager.removeMapping(mapping.id);

    expect(pmp.removes.map((call) => call.mapping.id)).toEqual([mapping.id]);
    expect(manager.getMappings()).toEqual([]);
    expect(clock.pendingTimerCount).toBe(0);
    expect(types().at(-1)).toBe('mapping-removed');
  });

  it('rejects an unknown id', async () => {
    const { manager } = await started();

    await expect(manager.removeMapping('nope')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('keeps the mapping alive when the gateway refuses to remove it', async () => {
    const { manager, pmp, clock } = await started();
    const mapping = await manager.addMapping(request);
    pmp.removeHandler = () => Promise.reject(new PortMappingError('ROUTER_ERROR', 'refused'));

    await expect(manager.removeMapping(mapping.id)).rejects.toThrow('refused');

    expect(manager.getMappings()).toHaveLength(1);
    expect(clock.pendingTimerCount).toBe(1);
    pmp.removeHandler = () => Promise.resolve();
    await expect(manager.removeMapping(mapping.id)).resolves.toBeUndefined();
  });

  it('rejects a second removal while the first is running', async () => {
    const { manager, pmp } = await started();
    const mapping = await manager.addMapping(request);
    const gate = deferred<undefined>();
    pmp.removeHandler = () => gate.promise;
    const first = manager.removeMapping(mapping.id);

    await expect(manager.removeMapping(mapping.id)).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });

    gate.resolve(undefined);
    await first;
  });
});

describe('PortManager renewal', () => {
  /** Waits until the renewal timer has fired and the attempt has finished. */
  async function advance(clock: FakeClock, ms: number): Promise<void> {
    await clock.advanceMsAsync(ms);
  }

  it('first renews between 1/2 and 5/8 of the lifetime, at the random point', async () => {
    const { manager, pmp, clock, random } = await started();
    random.enqueueFraction(0.5);
    await manager.addMapping(request);
    // 1/2 + 0.5 * 1/8 of 1000 s = 562.5 s... the window is 1/2 to 5/8, so half way is 9/16
    const due = 562_500;

    await advance(clock, due - 1);
    expect(pmp.renews).toHaveLength(0);
    await advance(clock, 1);

    expect(pmp.renews).toHaveLength(1);
  });

  it('renews again from the new grant, replaces the mapping, and emits mapping-renewed', async () => {
    const { manager, pmp, clock, random, only } = await started();
    random.enqueueFraction(0).enqueueFraction(0);
    await manager.addMapping(request);

    await advance(clock, 500_000);

    expect(only('mapping-renewed')).toHaveLength(1);
    expect(manager.getMappings()[0]?.createdAtMs).toBe(START_MS + 500_000);
    await advance(clock, 499_999);
    expect(pmp.renews).toHaveLength(1);
    await advance(clock, 1);
    expect(pmp.renews).toHaveLength(2);
  });

  it('retries a failed renewal at the next point of the schedule, closing in on expiry', async () => {
    const { manager, pmp, clock, random, only } = await started();
    random.enqueueFraction(0).enqueueFraction(0).enqueueFraction(0).enqueueFraction(0);
    await manager.addMapping(request);
    pmp.renewHandler = () => Promise.reject(new PortMappingError('NETWORK_TIMEOUT', 'slow'));

    await advance(clock, 500_000);
    expect(pmp.renews).toHaveLength(1);
    await advance(clock, 249_999);
    expect(pmp.renews).toHaveLength(1);
    await advance(clock, 1);
    expect(pmp.renews).toHaveLength(2);
    await advance(clock, 125_000);
    expect(pmp.renews).toHaveLength(3);
    expect(only('error')).toHaveLength(3);
    expect(only('error')[0]).toMatchObject({ mappingId: 'nat-pmp/192.168.1.1/TCP/8080' });
  });

  it('keeps attempts at least minRenewGapSeconds apart and none at or after expiry', async () => {
    const { manager, pmp, clock, random, only } = await started({ minRenewGapSeconds: 4 });
    for (let index = 0; index < 8; index += 1) {
      random.enqueueFraction(0);
    }
    await manager.addMapping({ ...request, lifetimeSeconds: 20 });
    const times: number[] = [];
    pmp.renewHandler = () => {
      times.push(clock.nowMs() - START_MS);
      return Promise.reject(new PortMappingError('NETWORK_TIMEOUT', 'slow'));
    };

    await advance(clock, 25_000);

    expect(times).toEqual([10_000, 15_000, 19_000]);
    expect(only('mapping-lost')).toHaveLength(1);
    expect(manager.getMappings()).toEqual([]);
  });

  it('does not retry before retryAfterSeconds has passed', async () => {
    const { manager, pmp, clock, random } = await started();
    random.enqueueFraction(0).enqueueFraction(0);
    await manager.addMapping(request);
    pmp.renewHandler = () =>
      Promise.reject(new PortMappingError('QUOTA_EXCEEDED', 'later', { retryAfterSeconds: 400 }));

    await advance(clock, 500_000);
    expect(pmp.renews).toHaveLength(1);
    // The schedule alone would try again at 750 s, but the hold-down runs to 900 s.
    await advance(clock, 399_999);
    expect(pmp.renews).toHaveLength(1);
    await advance(clock, 1);
    expect(pmp.renews).toHaveLength(2);
  });

  it('gives up when the hold-down runs past expiry', async () => {
    const { manager, pmp, clock, random, only } = await started();
    random.enqueueFraction(0).enqueueFraction(0);
    await manager.addMapping(request);
    pmp.renewHandler = () =>
      Promise.reject(new PortMappingError('QUOTA_EXCEEDED', 'later', { retryAfterSeconds: 5000 }));

    await advance(clock, 500_000);
    await advance(clock, 500_000);

    expect(pmp.renews).toHaveLength(1);
    expect(only('mapping-lost')).toHaveLength(1);
  });

  it('drops the mapping and emits mapping-lost at expiry, leaving no timers', async () => {
    const { manager, pmp, clock, random, only } = await started();
    random.enqueueFraction(0).enqueueFraction(0).enqueueFraction(0);
    await manager.addMapping(request);
    pmp.renewHandler = () => Promise.reject(new PortMappingError('NETWORK_TIMEOUT', 'down'));

    await advance(clock, 1_000_000);

    expect(only('mapping-lost')).toHaveLength(1);
    expect(only('mapping-lost')[0]?.mapping.expiresAtMs).toBe(START_MS + 1_000_000);
    expect(manager.getMappings()).toEqual([]);
    expect(clock.pendingTimerCount).toBe(0);
    // The application may ask again.
    pmp.addHandler = (t, r) => Promise.resolve(grant(clock, 'nat-pmp', t, r));
    await expect(manager.addMapping(request)).resolves.toBeDefined();
  });

  it('emits mapping-changed only when the port or address differs, and follows the new id', async () => {
    const { manager, pmp, clock, random, only } = await started();
    random.enqueueFraction(0).enqueueFraction(0).enqueueFraction(0);
    const first = await manager.addMapping(request);
    await advance(clock, 500_000);
    expect(only('mapping-changed')).toHaveLength(0);

    pmp.renewHandler = (mapping) =>
      Promise.resolve({
        ...regrant(clock, mapping),
        externalPort: 9999,
        id: 'nat-pmp/192.168.1.1/TCP/9999',
      });
    await advance(clock, 500_000);

    expect(only('mapping-changed')).toHaveLength(1);
    expect(only('mapping-changed')[0]?.previous.externalPort).toBe(8080);
    expect(only('mapping-changed')[0]?.mapping.externalPort).toBe(9999);
    expect(manager.getMappings().map((m) => m.id)).toEqual(['nat-pmp/192.168.1.1/TCP/9999']);
    // The id from addMapping still names it.
    await expect(manager.removeMapping(first.id)).resolves.toBeUndefined();
  });

  it('emits mapping-changed when the external address differs', async () => {
    const { manager, pmp, clock, random, only } = await started();
    random.enqueueFraction(0).enqueueFraction(0);
    await manager.addMapping(request);
    pmp.renewHandler = (mapping) =>
      Promise.resolve({ ...regrant(clock, mapping), externalAddress: '203.0.113.9' });

    await advance(clock, 500_000);

    expect(only('mapping-changed')).toHaveLength(1);
  });

  it('survives a renewal that throws something that is not an error', async () => {
    const { manager, pmp, clock, random, only } = await started();
    random.enqueueFraction(0).enqueueFraction(0);
    await manager.addMapping(request);
    // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- the point of the test
    pmp.renewHandler = () => Promise.reject('weird');

    await advance(clock, 500_000);

    expect(only('error')[0]?.error.message).toBe('weird');
  });

  it('splits waits that are longer than a timer can hold', async () => {
    const { manager, pmp, clock, random } = await started();
    random.enqueueFraction(0);
    const hundredDays = 100 * 24 * 3600;
    await manager.addMapping({ ...request, lifetimeSeconds: hundredDays });

    await advance(clock, hundredDays * 500 - 1);
    expect(pmp.renews).toHaveLength(0);
    await advance(clock, 1);
    expect(pmp.renews).toHaveLength(1);
  });

  it('removal during a renewal wins and aborts it', async () => {
    const { manager, pmp, clock, random, only } = await started();
    random.enqueueFraction(0).enqueueFraction(0);
    const mapping = await manager.addMapping(request);
    const gate = deferred<PortMapping>();
    let renewSignal: AbortSignal | undefined;
    pmp.renewHandler = (_mapping, options) => {
      renewSignal = options?.signal;
      return gate.promise;
    };
    await advance(clock, 500_000);
    expect(pmp.renews).toHaveLength(1);

    const removal = manager.removeMapping(mapping.id);
    await Promise.resolve();
    expect(renewSignal?.aborted).toBe(true);
    expect(pmp.removes).toHaveLength(0);
    gate.reject(new PortMappingError('ABORTED', 'aborted'));
    await removal;

    expect(pmp.removes).toHaveLength(1);
    expect(only('mapping-renewed')).toHaveLength(0);
    expect(only('error')).toHaveLength(0);
    expect(manager.getMappings()).toEqual([]);
    expect(clock.pendingTimerCount).toBe(0);
  });

  it('ignores the result of a renewal that finishes after the removal began', async () => {
    const { manager, pmp, clock, random, only } = await started();
    random.enqueueFraction(0).enqueueFraction(0);
    const mapping = await manager.addMapping(request);
    const gate = deferred<PortMapping>();
    pmp.renewHandler = () => gate.promise;
    await advance(clock, 500_000);

    const removal = manager.removeMapping(mapping.id);
    await Promise.resolve();
    gate.resolve(regrant(clock, mapping));
    await removal;

    expect(only('mapping-renewed')).toHaveLength(0);
    expect(manager.getMappings()).toEqual([]);
  });

  it('never runs two renewals of one mapping at once', async () => {
    const { manager, pmp, clock, random } = await started();
    random.enqueueFraction(0).enqueueFraction(0);
    await manager.addMapping(request);
    const gate = deferred<PortMapping>();
    pmp.renewHandler = () => gate.promise;

    await advance(clock, 500_000);
    await advance(clock, 400_000);

    expect(pmp.renews).toHaveLength(1);
  });
});

describe('PortManager gateway reset', () => {
  it('renews every other mapping at once and emits gateway-reset once', async () => {
    const { manager, pmp, clock, random, only } = await started();
    random.enqueueFraction(0).enqueueFraction(0).enqueueFraction(0.9).enqueueFraction(0.9);
    await manager.addMapping(request);
    await manager.addMapping({ ...request, internalPort: 9090 });
    await manager.addMapping({ ...request, internalPort: 7070 });
    pmp.hasGatewayReset = () => true;

    // The first mapping's timer fires at 500 s. The other two would not renew until later.
    await clock.advanceMsAsync(500_000);

    expect(pmp.renews.map((call) => call.mapping.internalPort).sort()).toEqual([7070, 8080, 9090]);
    expect(only('gateway-reset')).toHaveLength(1);
    expect(only('gateway-reset')[0]).toMatchObject({ natProtocol: 'nat-pmp' });
    expect(only('mapping-renewed')).toHaveLength(3);
  });

  it('does not flag a reset when the client has no opinion or says no', async () => {
    const { manager, pmp, clock, random, only } = await started();
    random.enqueueFraction(0).enqueueFraction(0).enqueueFraction(0);
    await manager.addMapping(request);
    await manager.addMapping({ ...request, internalPort: 9090 });

    await clock.advanceMsAsync(500_000);
    pmp.hasGatewayReset = () => false;
    await clock.advanceMsAsync(500_000);

    expect(only('gateway-reset')).toHaveLength(0);
  });

  it('passes the previous and the new grant to the client', async () => {
    const { manager, pmp, clock, random } = await started();
    random.enqueueFraction(0).enqueueFraction(0);
    const first = await manager.addMapping(request);
    const seen: PortMapping[][] = [];
    pmp.hasGatewayReset = (previous, current) => {
      seen.push([previous, current]);
      return false;
    };

    await clock.advanceMsAsync(500_000);

    expect(seen).toHaveLength(1);
    expect(seen[0]?.[0]).toBe(first);
    expect(seen[0]?.[1]?.createdAtMs).toBe(START_MS + 500_000);
  });
});

describe('PortManager events', () => {
  it('stops delivering after unsubscribe, and ignores a listener that throws', async () => {
    const { manager } = await started();
    const received: string[] = [];
    manager.subscribe(() => {
      throw new Error('bad subscriber');
    });
    const unsubscribe = manager.subscribe((event) => received.push(event.type));

    await manager.addMapping(request);
    unsubscribe();
    await manager.addMapping({ ...request, internalPort: 9090 });

    expect(received).toEqual(['mapping-added']);
    expect(manager.getMappings()).toHaveLength(2);
  });
});

describe('PortManager memento', () => {
  it('createMemento is a deep copy that survives JSON', async () => {
    const { manager, clock } = await started();
    const mapping = await manager.addMapping(request);
    clock.advanceMs(5);

    const memento = manager.createMemento();

    expect(memento).toMatchObject({ version: 1, createdAtMs: START_MS + 5, mappings: [mapping] });
    expect(memento.instanceId).toMatch(/^[0-9a-f]{32}$/);
    expect(parseMemento(JSON.parse(JSON.stringify(memento)))).toEqual(memento);
    expect(memento.mappings[0]).not.toBe(mapping);
    (memento.mappings as PortMapping[]).length = 0;
    expect(manager.createMemento().mappings).toHaveLength(1);
  });

  it('keeps one instance id for the life of the manager', async () => {
    const { manager } = await started();

    expect(manager.createMemento().instanceId).toBe(manager.createMemento().instanceId);
  });

  it('saves to the store after add, renew, remove, and loss', async () => {
    const { manager, store, clock, random } = await started({ withStore: true });
    expect((await store?.load())?.mappings).toBeUndefined();

    const mapping = await manager.addMapping(request);
    expect((await store?.load())?.mappings.map((m) => m.id)).toEqual([mapping.id]);

    await clock.advanceMsAsync(500_000 * 2);
    expect((await store?.load())?.mappings[0]?.createdAtMs).toBeGreaterThan(START_MS);

    await manager.removeMapping(mapping.id);
    expect((await store?.load())?.mappings).toEqual([]);
    expect(random.requestedLengths).toContain(16);
  });

  it('saves after a mapping is lost', async () => {
    const { manager, store, pmp, clock } = await started({ withStore: true });
    await manager.addMapping(request);
    pmp.renewHandler = () => Promise.reject(new PortMappingError('NETWORK_TIMEOUT', 'down'));

    await clock.advanceMsAsync(1_000_000);

    expect((await store?.load())?.mappings).toEqual([]);
  });

  it('reports a failing save as an error event and still completes the operation', async () => {
    const { manager, events } = await started({ withStore: true });
    const failing = {
      load: () => Promise.resolve(undefined),
      save: () => Promise.reject(new Error('disk full')),
      clear: () => Promise.resolve(),
    };
    const clock = new FakeClock(START_MS);
    const other = new PortManager({
      transport: {} as never,
      clock,
      scheduler: clock,
      random: new FakeRandomSource(),
      locator: new StaticGatewayLocator(target),
      clients: [new FakeProtocolClient('nat-pmp', clock)],
      store: failing,
    });
    const seen: PortManagerEvent[] = [];
    other.subscribe((event) => seen.push(event));
    await other.start();

    await expect(other.addMapping(request)).resolves.toBeDefined();

    expect(seen.filter((event) => event.type === 'error')).toHaveLength(1);
    expect(events).toBeDefined();
    expect(manager.getMappings()).toEqual([]);
  });
});

describe('PortManager.recover and start recovery', () => {
  const old = (
    clock: FakeClock,
    request2: MappingRequest,
    natProtocol: 'pcp' | 'nat-pmp' | 'upnp' = 'nat-pmp',
  ) => grant(clock, natProtocol, target, request2);

  function memento(mappings: PortMapping[]): MappingMemento {
    return {
      version: 1,
      instanceId: 'a'.repeat(32),
      createdAtMs: START_MS - 10,
      mappings,
      links: {},
    };
  }

  it('adopt renews each mapping through its own client and manages it again', async () => {
    const { manager, pmp, upnp, clock, only } = await started();
    const a = old(clock, request);
    const b = old(clock, { ...request, internalPort: 9090 }, 'upnp');

    const report = await manager.recover(memento([a, b]), 'adopt');

    expect(report.policy).toBe('adopt');
    expect(report.results).toEqual([
      { id: a.id, outcome: 'adopted' },
      { id: b.id, outcome: 'adopted' },
    ]);
    expect(pmp.renews.map((call) => call.mapping.id)).toEqual([a.id]);
    expect(upnp.renews.map((call) => call.mapping.id)).toEqual([b.id]);
    expect(
      manager
        .getMappings()
        .map((m) => m.id)
        .sort(),
    ).toEqual([a.id, b.id].sort());
    expect(only('mapping-added')).toHaveLength(2);
    expect(clock.pendingTimerCount).toBe(2);
  });

  it('adopt reports a failure without stopping the others', async () => {
    const { manager, pmp, clock } = await started();
    const a = old(clock, request);
    const b = old(clock, { ...request, internalPort: 9090 });
    pmp.renewHandler = (mapping) =>
      mapping.id === a.id
        ? Promise.reject(new PortMappingError('ROUTER_ERROR', 'gone'))
        : Promise.resolve(regrant(clock, mapping));

    const report = await manager.recover(memento([a, b]), 'adopt');

    expect(report.results.map((r) => r.outcome)).toEqual(['failed', 'adopted']);
    expect(report.results[0]?.error).toMatchObject({ code: 'ROUTER_ERROR' });
    expect(manager.getMappings().map((m) => m.id)).toEqual([b.id]);
  });

  it('release removes each mapping and manages nothing', async () => {
    const { manager, pmp, clock, only } = await started();
    const a = old(clock, request);
    const b = old(clock, { ...request, internalPort: 9090 });
    pmp.removeHandler = (mapping) =>
      mapping.id === b.id
        ? Promise.reject(new PortMappingError('ROUTER_ERROR', 'stuck'))
        : Promise.resolve();

    const report = await manager.recover(memento([a, b]), 'release');

    expect(report.results.map((r) => r.outcome)).toEqual(['released', 'failed']);
    expect(manager.getMappings()).toEqual([]);
    expect(clock.pendingTimerCount).toBe(0);
    expect(only('mapping-removed').map((e) => e.mapping.id)).toEqual([a.id]);
  });

  it('skips mappings of another gateway or interface', async () => {
    const { manager, pmp, clock } = await started();
    const elsewhere: PortMapping = {
      ...old(clock, request),
      target: { interfaceAddress: '10.0.0.2', gatewayAddress: '10.0.0.1' },
    };

    const report = await manager.recover(memento([elsewhere]), 'adopt');

    expect(report.results[0]).toMatchObject({ outcome: 'skipped' });
    expect(pmp.renews).toHaveLength(0);
  });

  it('skips a mapping that is already managed or whose port is taken', async () => {
    const { manager, clock } = await started();
    const existing = await manager.addMapping(request);

    const report = await manager.recover(
      memento([existing, old(clock, { ...request, externalPort: 7777 })]),
      'adopt',
    );

    expect(report.results.map((r) => r.outcome)).toEqual(['skipped', 'skipped']);
  });

  it('fails a mapping whose protocol is not enabled', async () => {
    const { manager, clock } = await started({ protocols: ['nat-pmp'] });
    const report = await manager.recover(memento([old(clock, request, 'upnp')]), 'adopt');

    expect(report.results[0]).toMatchObject({ outcome: 'failed' });
    expect(report.results[0]?.error).toMatchObject({ code: 'UNSUPPORTED_PROTOCOL' });
  });

  it('needs start first', async () => {
    const { manager } = setup();

    await expect(manager.recover(memento([]), 'adopt')).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
  });

  it('saves the resulting set, so a released mapping is not adopted next time', async () => {
    const { manager, store, clock } = await started({ withStore: true });
    const a = old(clock, request);
    await store?.save(memento([a]));

    await manager.recover(memento([a]), 'release');

    expect((await store?.load())?.mappings).toEqual([]);
  });

  it('start with recovery loads from the store and adopts by default', async () => {
    const { manager, store, pcp, clock } = setup({ withStore: true });
    pcp.probeHandler = () => Promise.resolve(false);
    const a = old(clock, request);
    await store?.save(memento([a]));

    const result = await manager.start({ recovery: {} });

    expect(result.recovery?.policy).toBe('adopt');
    expect(result.recovery?.results[0]).toMatchObject({ id: a.id, outcome: 'adopted' });
    expect(manager.getMappings()).toHaveLength(1);
  });

  it('start with recovery can release', async () => {
    const { manager, store, pmp, pcp, clock } = setup({ withStore: true });
    pcp.probeHandler = () => Promise.resolve(false);
    await store?.save(memento([old(clock, request)]));

    const result = await manager.start({ recovery: { policy: 'release' } });

    expect(result.recovery?.results[0]?.outcome).toBe('released');
    expect(pmp.removes).toHaveLength(1);
  });

  it('start with recovery and an empty store recovers nothing', async () => {
    const { manager } = setup({ withStore: true });

    const result = await manager.start({ recovery: {} });

    expect(result.recovery).toBeUndefined();
  });

  it('start with recovery reports an unreadable memento and carries on', async () => {
    const clock = new FakeClock(START_MS);
    const manager = new PortManager({
      transport: {} as never,
      clock,
      scheduler: clock,
      random: new FakeRandomSource(),
      locator: new StaticGatewayLocator(target),
      clients: [new FakeProtocolClient('nat-pmp', clock)],
      store: {
        load: () => Promise.reject(new PortMappingError('INVALID_ARGUMENT', 'corrupt')),
        save: () => Promise.resolve(),
        clear: () => Promise.resolve(),
      },
    });
    const seen: PortManagerEvent[] = [];
    manager.subscribe((event) => seen.push(event));

    const result = await manager.start({ recovery: {} });

    expect(result.recovery).toBeUndefined();
    expect(seen.filter((event) => event.type === 'error')).toHaveLength(1);
  });
});

describe('PortManager.stop', () => {
  it('removes every mapping, clears the store, and leaves no timers', async () => {
    const { manager, pmp, store, clock, only } = await started({ withStore: true });
    await manager.addMapping(request);
    await manager.addMapping({ ...request, internalPort: 9090 });

    await manager.stop();

    expect(pmp.removes).toHaveLength(2);
    expect(only('mapping-removed')).toHaveLength(2);
    expect(await store?.load()).toBeUndefined();
    expect(clock.pendingTimerCount).toBe(0);
    expect(manager.getMappings()).toEqual([]);
  });

  it('with removeMappings false leaves the mappings and keeps the final snapshot', async () => {
    const { manager, pmp, store, clock } = await started({ withStore: true });
    const mapping = await manager.addMapping(request);

    await manager.stop({ removeMappings: false });

    expect(pmp.removes).toHaveLength(0);
    expect((await store?.load())?.mappings.map((m) => m.id)).toEqual([mapping.id]);
    expect(clock.pendingTimerCount).toBe(0);
  });

  it('reports a mapping it could not remove, keeps it in the snapshot, and does not reject', async () => {
    const { manager, pmp, store, only } = await started({ withStore: true });
    const stuck = await manager.addMapping(request);
    await manager.addMapping({ ...request, internalPort: 9090 });
    pmp.removeHandler = (mapping) =>
      mapping.id === stuck.id
        ? Promise.reject(new PortMappingError('ROUTER_ERROR', 'stuck'))
        : Promise.resolve();

    await expect(manager.stop()).resolves.toBeUndefined();

    expect(only('error')).toHaveLength(1);
    expect(only('error')[0]?.mappingId).toBe(stuck.id);
    expect((await store?.load())?.mappings.map((m) => m.id)).toEqual([stuck.id]);
  });

  it('aborts a renewal in flight and waits for it', async () => {
    const { manager, pmp, clock, random, only } = await started();
    random.enqueueFraction(0).enqueueFraction(0);
    await manager.addMapping(request);
    let signal: AbortSignal | undefined;
    pmp.renewHandler = (_mapping, options) => {
      signal = options?.signal;
      return new Promise((_resolve, reject) => {
        options?.signal?.addEventListener('abort', () => {
          reject(new PortMappingError('ABORTED', 'aborted'));
        });
      });
    };
    await clock.advanceMsAsync(500_000);

    await manager.stop({ removeMappings: false });

    expect(signal?.aborted).toBe(true);
    expect(only('mapping-lost')).toHaveLength(0);
    expect(clock.pendingTimerCount).toBe(0);
  });

  it('aborts an addMapping that is still waiting for the gateway', async () => {
    const { manager, pmp } = await started();
    pmp.addHandler = (_target, _request, options) =>
      new Promise((_resolve, reject) => {
        options?.signal?.addEventListener('abort', () => {
          reject(new PortMappingError('ABORTED', 'aborted'));
        });
      });
    const pending = manager.addMapping(request);

    await manager.stop();

    await expect(pending).rejects.toMatchObject({ code: 'ABORTED' });
  });

  it('can start again afterwards', async () => {
    const { manager } = await started();
    await manager.addMapping(request);
    await manager.stop();

    await expect(manager.addMapping(request)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await manager.start();
    await expect(manager.addMapping(request)).resolves.toBeDefined();
  });
});

describe('PortManager stable ids', () => {
  const MOVED = 'nat-pmp/192.168.1.1/TCP/9999';
  const moveTo =
    (clock: FakeClock, port: number) =>
    (mapping: PortMapping): Promise<PortMapping> =>
      Promise.resolve({
        ...regrant(clock, mapping),
        externalPort: port,
        id: `nat-pmp/192.168.1.1/TCP/${String(port)}`,
      });

  it('finds a mapping by the id it was first given after its port changed', async () => {
    const { manager, pmp, clock, random } = await started();
    random.enqueueFraction(0).enqueueFraction(0);
    const first = await manager.addMapping(request);
    pmp.renewHandler = moveTo(clock, 9999);

    await clock.advanceMsAsync(500_000);

    expect(manager.getMapping(first.id)?.externalPort).toBe(9999);
    expect(manager.getMapping(MOVED)?.externalPort).toBe(9999);
    expect(manager.getMapping('unknown')).toBeUndefined();
    expect(manager.getMappings().map((m) => m.id)).toEqual([MOVED]);
  });

  it('removes through the first id, and that removes the mapping under its new id', async () => {
    const { manager, pmp, clock, random } = await started();
    random.enqueueFraction(0).enqueueFraction(0);
    const first = await manager.addMapping(request);
    pmp.renewHandler = moveTo(clock, 9999);
    await clock.advanceMsAsync(500_000);

    await manager.removeMapping(first.id);

    expect(pmp.removes.at(-1)?.mapping.id).toBe(MOVED);
    expect(manager.getMappings()).toEqual([]);
    expect(manager.getMapping(first.id)).toBeUndefined();
    await expect(manager.removeMapping(first.id)).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
  });

  it('follows a chain of moves, and every earlier id still works', async () => {
    const { manager, pmp, clock, random } = await started();
    for (let i = 0; i < 3; i += 1) {
      random.enqueueFraction(0);
    }
    const first = await manager.addMapping(request);
    pmp.renewHandler = moveTo(clock, 9001);
    await clock.advanceMsAsync(500_000);
    pmp.renewHandler = moveTo(clock, 9002);
    await clock.advanceMsAsync(500_000);

    expect(manager.getMapping(first.id)?.externalPort).toBe(9002);
    expect(manager.getMapping('nat-pmp/192.168.1.1/TCP/9001')?.externalPort).toBe(9002);
    expect(manager.createMemento().links).toEqual({
      [first.id]: 'nat-pmp/192.168.1.1/TCP/9002',
      'nat-pmp/192.168.1.1/TCP/9001': 'nat-pmp/192.168.1.1/TCP/9002',
    });
  });

  it('drops the link when the port moves back to an id it had', async () => {
    const { manager, pmp, clock, random } = await started();
    random.enqueueFraction(0).enqueueFraction(0).enqueueFraction(0);
    const first = await manager.addMapping(request);
    pmp.renewHandler = moveTo(clock, 9001);
    await clock.advanceMsAsync(500_000);
    pmp.renewHandler = moveTo(clock, 8080);
    await clock.advanceMsAsync(500_000);

    expect(manager.createMemento().links).toEqual({ 'nat-pmp/192.168.1.1/TCP/9001': first.id });
    expect(manager.getMapping(first.id)?.externalPort).toBe(8080);
  });

  it('forgets the links when the mapping is lost', async () => {
    const { manager, pmp, clock, random } = await started();
    random.enqueueFraction(0).enqueueFraction(0);
    const first = await manager.addMapping(request);
    pmp.renewHandler = moveTo(clock, 9999);
    await clock.advanceMsAsync(500_000);
    pmp.renewHandler = () => Promise.reject(new PortMappingError('NETWORK_TIMEOUT', 'down'));

    await clock.advanceMsAsync(1_000_000);

    expect(manager.getMapping(first.id)).toBeUndefined();
    expect(manager.createMemento().links).toEqual({});
  });

  it('keeps the links in the snapshot and restores them when adopting', async () => {
    const { manager, pmp, store, clock, random } = await started({ withStore: true });
    random.enqueueFraction(0).enqueueFraction(0);
    const first = await manager.addMapping(request);
    pmp.renewHandler = moveTo(clock, 9999);
    await clock.advanceMsAsync(500_000);
    const saved = await store?.load();
    if (saved === undefined) {
      throw new Error('nothing was saved');
    }
    expect(saved.links).toEqual({ [first.id]: MOVED });
    await manager.stop({ removeMappings: false });

    const other = setup({ withStore: true });
    other.pcp.probeHandler = () => Promise.resolve(false);
    await other.manager.start();
    const report = await other.manager.recover(saved, 'adopt');

    expect(report.results[0]?.outcome).toBe('adopted');
    expect(other.manager.getMapping(first.id)?.id).toBe(MOVED);
    await other.manager.removeMapping(first.id);
    expect(other.manager.getMappings()).toEqual([]);
  });

  it('repoints old links when an adopted mapping comes back on yet another port', async () => {
    const { manager, pmp, clock } = await started();
    const original = grant(clock, 'nat-pmp', target, request);
    const moved = { ...original, externalPort: 9999, id: MOVED };
    pmp.renewHandler = moveTo(clock, 7777);

    await manager.recover(
      {
        version: 1,
        instanceId: 'a'.repeat(32),
        createdAtMs: 0,
        mappings: [moved],
        links: { [original.id]: MOVED },
      },
      'adopt',
    );

    const now = 'nat-pmp/192.168.1.1/TCP/7777';
    expect(manager.getMapping(original.id)?.id).toBe(now);
    expect(manager.getMapping(MOVED)?.id).toBe(now);
  });

  it('skips adopting a mapping that is already reachable through an old id', async () => {
    const { manager, pmp, clock, random } = await started();
    random.enqueueFraction(0).enqueueFraction(0);
    const first = await manager.addMapping(request);
    pmp.renewHandler = moveTo(clock, 9999);
    await clock.advanceMsAsync(500_000);

    const report = await manager.recover(
      { version: 1, instanceId: 'a'.repeat(32), createdAtMs: 0, mappings: [first], links: {} },
      'adopt',
    );

    expect(report.results[0]?.outcome).toBe('skipped');
  });
});
