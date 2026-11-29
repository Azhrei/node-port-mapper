import { describe, expect, it } from 'vitest';
import { PortMappingError } from '../src/index.js';
import { selectProtocol } from '../src/manager/protocol-selection.js';
import { deferred } from './doubles/deferred.js';
import { FakeClock } from './doubles/fake-clock.js';
import { FakeProtocolClient } from './doubles/fake-protocol-client.js';

const target = { interfaceAddress: '192.168.1.20', gatewayAddress: '192.168.1.1' };

function clients(): { pcp: FakeProtocolClient; pmp: FakeProtocolClient; upnp: FakeProtocolClient } {
  const clock = new FakeClock(0);
  return {
    pcp: new FakeProtocolClient('pcp', clock),
    pmp: new FakeProtocolClient('nat-pmp', clock),
    upnp: new FakeProtocolClient('upnp', clock),
  };
}

describe('selectProtocol', () => {
  it('picks the first client in order that answers, and probes all of them', async () => {
    const { pcp, pmp, upnp } = clients();
    pcp.probeHandler = () => Promise.resolve(false);

    const selection = await selectProtocol([pcp, pmp, upnp], target, undefined);

    expect(selection.selected).toBe(pmp);
    expect(pcp.calls).toEqual(['probe']);
    expect(pmp.calls).toEqual(['probe']);
    expect(upnp.calls).toEqual(['probe']);
    expect(selection.answered).toEqual(['nat-pmp', 'upnp']);
    expect(await selection.fallbacks()).toEqual([upnp]);
  });

  it('waits for a slow high priority probe instead of taking a fast lower one', async () => {
    const { pcp, pmp } = clients();
    const slow = deferred<boolean>();
    pcp.probeHandler = () => slow.promise;
    let result: string | undefined;
    const outcome = selectProtocol([pcp, pmp], target, undefined).then((selection) => {
      result = selection.selected.natProtocol;
    });

    await Promise.resolve();
    await Promise.resolve();
    expect(result).toBeUndefined();

    slow.resolve(true);
    await outcome;
    expect(result).toBe('pcp');
  });

  it('does not wait for slow probes behind the winner, and fallbacks wait for them', async () => {
    const { pcp, pmp, upnp } = clients();
    const slow = deferred<boolean>();
    upnp.probeHandler = () => slow.promise;

    const selection = await selectProtocol([pcp, pmp, upnp], target, undefined);

    expect(selection.selected).toBe(pcp);
    // `answered` holds only what had answered when the winner was known.
    expect(selection.answered[0]).toBe('pcp');
    expect(selection.answered).not.toContain('upnp');
    let settled = false;
    const fallbacks = selection.fallbacks().then((list) => {
      settled = true;
      return list;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    slow.resolve(true);
    expect(await fallbacks).toEqual([pmp, upnp]);
  });

  it('counts a lower priority probe that fails as no answer', async () => {
    const { pcp, pmp } = clients();
    pmp.probeHandler = () => Promise.reject(new Error('socket'));

    const selection = await selectProtocol([pcp, pmp], target, undefined);

    expect(await selection.fallbacks()).toEqual([]);
  });

  it('rejects UNSUPPORTED_PROTOCOL when nothing answers, naming what it tried', async () => {
    const { pcp, pmp } = clients();
    pcp.probeHandler = () => Promise.resolve(false);
    pmp.probeHandler = () => Promise.resolve(false);

    await expect(selectProtocol([pcp, pmp], target, undefined)).rejects.toMatchObject({
      code: 'UNSUPPORTED_PROTOCOL',
      message: expect.stringContaining('pcp, nat-pmp') as string,
    });
  });

  it('fails when a probe ahead of the winner rejects, and aborts the others', async () => {
    const { pcp, pmp } = clients();
    const failure = new PortMappingError('NETWORK_ERROR', 'no socket');
    pcp.probeHandler = () => Promise.reject(failure);
    let signal: AbortSignal | undefined;
    pmp.probeHandler = (_target, options) => {
      signal = options?.signal;
      return new Promise<boolean>(() => undefined);
    };

    await expect(selectProtocol([pcp, pmp], target, undefined)).rejects.toBe(failure);

    expect(signal?.aborted).toBe(true);
  });

  it('wraps a rejection that is not an error', async () => {
    const { pcp } = clients();
    // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- the point of the test
    pcp.probeHandler = () => Promise.reject('plain string');

    await expect(selectProtocol([pcp], target, undefined)).rejects.toThrow('plain string');
  });

  it('forwards the caller abort to every probe while waiting', async () => {
    const { pcp, pmp } = clients();
    const signals: AbortSignal[] = [];
    for (const client of [pcp, pmp]) {
      client.probeHandler = (_target, options) =>
        new Promise<boolean>((_resolve, reject) => {
          if (options?.signal !== undefined) {
            signals.push(options.signal);
          }
          options?.signal?.addEventListener('abort', () => {
            reject(new PortMappingError('ABORTED', 'aborted'));
          });
        });
    }
    const controller = new AbortController();
    const outcome = selectProtocol([pcp, pmp], target, controller.signal);

    controller.abort();

    await expect(outcome).rejects.toMatchObject({ code: 'ABORTED' });
    expect(signals.every((signal) => signal.aborted)).toBe(true);
  });

  it('stops forwarding once chosen, and cancel aborts probes still running', async () => {
    const { pcp, upnp } = clients();
    let upnpSignal: AbortSignal | undefined;
    upnp.probeHandler = (_target, options) => {
      upnpSignal = options?.signal;
      return new Promise<boolean>(() => undefined);
    };
    const controller = new AbortController();

    const selection = await selectProtocol([pcp, upnp], target, controller.signal);
    controller.abort();
    expect(upnpSignal?.aborted).toBe(false);

    selection.cancel();
    expect(upnpSignal?.aborted).toBe(true);
  });
});
