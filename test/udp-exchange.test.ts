import { describe, expect, it } from 'vitest';
import { PortMappingError, type UdpMessage, type UdpSocket } from '../src/index.js';
import { udpExchange, type RetryPolicy } from '../src/network/udp-exchange.js';
import { FakeClock } from './doubles/fake-clock.js';
import { FakeRandomSource } from './doubles/fake-random-source.js';
import { FakeUdpSocket } from './doubles/fake-udp-socket.js';

const retry: RetryPolicy = { initialDelayMs: 250, maxAttempts: 4 };
const reply = (byte: number): UdpMessage => ({
  data: Uint8Array.of(byte),
  address: '192.168.1.1',
  port: 5351,
});

/** Accepts a datagram whose first byte is 1 and returns that byte. */
const acceptOnes = (message: UdpMessage): number | undefined =>
  message.data[0] === 1 ? 1 : undefined;

function start(
  overrides: {
    retry?: RetryPolicy;
    signal?: AbortSignal;
    socket?: UdpSocket;
    random?: FakeRandomSource;
  } = {},
) {
  const clock = new FakeClock();
  const socket = new FakeUdpSocket();
  const promise = udpExchange({
    socket: overrides.socket ?? socket,
    request: Uint8Array.of(9, 9),
    port: 5351,
    address: '192.168.1.1',
    retry: overrides.retry ?? retry,
    scheduler: clock,
    accept: acceptOnes,
    ...(overrides.signal === undefined ? {} : { signal: overrides.signal }),
    ...(overrides.random === undefined ? {} : { random: overrides.random }),
  });
  /** Settles to the value or the error, so a test never leaves a rejection unhandled. */
  const outcome = promise.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
  return { clock, socket, outcome };
}

describe('udpExchange', () => {
  it('sends at once, then again after 250, 500, and 1000 ms of waiting', async () => {
    const { clock, socket } = start();
    expect(socket.sent).toHaveLength(1);

    await clock.advanceMsAsync(249);
    expect(socket.sent).toHaveLength(1);
    await clock.advanceMsAsync(1);
    expect(socket.sent).toHaveLength(2);

    await clock.advanceMsAsync(499);
    expect(socket.sent).toHaveLength(2);
    await clock.advanceMsAsync(1);
    expect(socket.sent).toHaveLength(3);

    await clock.advanceMsAsync(1000);
    expect(socket.sent).toHaveLength(4);
    expect(socket.sent[0]).toEqual({
      data: Uint8Array.of(9, 9),
      port: 5351,
      address: '192.168.1.1',
    });
  });

  it('rejects with NETWORK_TIMEOUT after the last wait, with no further sends', async () => {
    const { clock, socket, outcome } = start();

    await clock.advanceMsAsync(250 + 500 + 1000 + 1999);
    expect(socket.sent).toHaveLength(4);
    expect(clock.pendingTimerCount).toBe(1);

    await clock.advanceMsAsync(1);
    const result = await outcome;

    expect(result).toMatchObject({
      error: expect.objectContaining({ code: 'NETWORK_TIMEOUT' }) as unknown,
    });
    expect(socket.sent).toHaveLength(4);
    expect(clock.pendingTimerCount).toBe(0);
    expect(socket.listenerCount).toBe(0);
  });

  it('with one attempt waits once and then times out', async () => {
    const { clock, socket, outcome } = start({ retry: { initialDelayMs: 100, maxAttempts: 1 } });

    await clock.advanceMsAsync(100);

    expect(await outcome).toMatchObject({ error: { code: 'NETWORK_TIMEOUT' } });
    expect(socket.sent).toHaveLength(1);
  });

  it('resolves with the accepted reply and stops retrying', async () => {
    const { clock, socket, outcome } = start();

    socket.receive(reply(1));

    expect(await outcome).toEqual({ value: 1 });
    await clock.advanceMsAsync(10_000);
    expect(socket.sent).toHaveLength(1);
    expect(clock.pendingTimerCount).toBe(0);
    expect(socket.listenerCount).toBe(0);
  });

  it('resolves with a reply that arrives after a retry', async () => {
    const { clock, socket, outcome } = start();

    await clock.advanceMsAsync(250);
    socket.receive(reply(1));

    expect(await outcome).toEqual({ value: 1 });
    expect(socket.sent).toHaveLength(2);
  });

  it('keeps waiting when a datagram is ignored', async () => {
    const { clock, socket, outcome } = start();
    let settled = false;
    void outcome.then(() => {
      settled = true;
    });

    socket.receive(reply(0));
    await clock.advanceMsAsync(100);
    expect(settled).toBe(false);

    socket.receive(reply(1));
    expect(await outcome).toEqual({ value: 1 });
  });

  it('rejects with the error that accept throws and releases everything', async () => {
    const clock = new FakeClock();
    const socket = new FakeUdpSocket();
    const failure = new PortMappingError('INVALID_RESPONSE', 'bad reply');
    const outcome = udpExchange({
      socket,
      request: Uint8Array.of(1),
      port: 1,
      address: 'a',
      retry,
      scheduler: clock,
      accept: () => {
        throw failure;
      },
    }).then(
      () => undefined,
      (error: unknown) => error,
    );

    socket.receive(reply(1));

    expect(await outcome).toBe(failure);
    expect(clock.pendingTimerCount).toBe(0);
    expect(socket.listenerCount).toBe(0);
  });

  it('passes through a PortMappingError from a failing send', async () => {
    const socket = new FakeUdpSocket();
    socket.close();
    const { outcome } = start({ socket });

    expect(await outcome).toMatchObject({ error: { code: 'NETWORK_ERROR' } });
  });

  it('wraps any other send failure as NETWORK_ERROR with the cause', async () => {
    const boom = new Error('boom');
    const failing: UdpSocket = {
      send: () => Promise.reject(boom),
      onMessage: () => () => undefined,
      close: () => undefined,
    };
    const { clock, outcome } = start({ socket: failing });

    const result = await outcome;

    expect(result).toMatchObject({ error: { code: 'NETWORK_ERROR', cause: boom } });
    expect(clock.pendingTimerCount).toBe(0);
  });

  it('rejects with ABORTED, keeping the reason, when the signal fires mid-wait', async () => {
    const controller = new AbortController();
    const { clock, socket, outcome } = start({ signal: controller.signal });

    await clock.advanceMsAsync(100);
    controller.abort('user cancelled');
    const result = await outcome;

    expect(result).toMatchObject({ error: { code: 'ABORTED', cause: 'user cancelled' } });
    expect(clock.pendingTimerCount).toBe(0);
    expect(socket.listenerCount).toBe(0);
  });

  it('sends nothing when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const { socket, outcome } = start({ signal: controller.signal });

    expect(await outcome).toMatchObject({ error: { code: 'ABORTED' } });
    expect(socket.sent).toHaveLength(0);
    expect(socket.listenerCount).toBe(0);
  });

  it('ignores an abort that happens after it has finished', async () => {
    const controller = new AbortController();
    const { socket, outcome } = start({ signal: controller.signal });

    socket.receive(reply(1));
    expect(await outcome).toEqual({ value: 1 });

    expect(() => {
      controller.abort();
    }).not.toThrow();
  });

  it.each([
    { initialDelayMs: 0, maxAttempts: 3 },
    { initialDelayMs: -5, maxAttempts: 3 },
    { initialDelayMs: Number.NaN, maxAttempts: 3 },
    { initialDelayMs: 100, maxAttempts: 0 },
    { initialDelayMs: 100, maxAttempts: 1.5 },
    { initialDelayMs: 100, maxAttempts: 3, maxDelayMs: 50 },
    { initialDelayMs: 100, maxAttempts: 3, jitter: -0.1 },
    { initialDelayMs: 100, maxAttempts: 3, jitter: 1 },
  ])('rejects the invalid retry policy %o without sending', async (policy) => {
    const { socket, outcome } = start({ retry: policy });

    expect(await outcome).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
    expect(socket.sent).toHaveLength(0);
  });

  it('caps each wait at maxDelayMs', async () => {
    const { clock, socket } = start({
      retry: { initialDelayMs: 100, maxAttempts: 6, maxDelayMs: 300 },
    });

    // waits are 100, 200, 300, 300, 300
    await clock.advanceMsAsync(100 + 200 + 300);
    expect(socket.sent).toHaveLength(4);
    await clock.advanceMsAsync(299);
    expect(socket.sent).toHaveLength(4);
    await clock.advanceMsAsync(1);
    expect(socket.sent).toHaveLength(5);
  });

  it('scales every wait by 1 plus jitter times the random swing', async () => {
    // fractions 0 then 0.5 then 0.75 give factors 0.9, 1.0, and 1.05 for a jitter of 0.1
    const random = new FakeRandomSource()
      .enqueueFraction(0)
      .enqueueFraction(0.5)
      .enqueueFraction(0.75);
    const { clock, socket } = start({
      retry: { initialDelayMs: 1000, maxAttempts: 3, jitter: 0.1 },
      random,
    });

    await clock.advanceMsAsync(899);
    expect(socket.sent).toHaveLength(1);
    await clock.advanceMsAsync(1);
    expect(socket.sent).toHaveLength(2);

    await clock.advanceMsAsync(1999);
    expect(socket.sent).toHaveLength(2);
    await clock.advanceMsAsync(1);
    expect(socket.sent).toHaveLength(3);

    await clock.advanceMsAsync(4199);
    expect(socket.sent).toHaveLength(3);
    expect(random.requestedLengths).toEqual([4, 4, 4]);
  });

  it('rejects jitter without a random source, before sending', async () => {
    const { socket, outcome } = start({
      retry: { initialDelayMs: 100, maxAttempts: 3, jitter: 0.1 },
    });

    expect(await outcome).toMatchObject({ error: { code: 'INVALID_ARGUMENT' } });
    expect(socket.sent).toHaveLength(0);
  });

  it('ignores the random source when no jitter is configured', async () => {
    const random = new FakeRandomSource();
    const { clock, socket } = start({ random });

    await clock.advanceMsAsync(250);

    expect(socket.sent).toHaveLength(2);
    expect(random.requestedLengths).toEqual([]);
  });
});
