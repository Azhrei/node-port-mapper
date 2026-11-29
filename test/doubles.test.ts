import { describe, expect, it, vi } from 'vitest';
import type { HttpResponse, UdpMessage } from '../src/index.js';
import { FakeClock } from './doubles/fake-clock.js';
import { FakeNetworkTransport } from './doubles/fake-network-transport.js';
import { FakeUdpSocket } from './doubles/fake-udp-socket.js';

const reply: UdpMessage = { data: Uint8Array.of(0, 128), address: '192.168.1.1', port: 5351 };

describe('FakeUdpSocket', () => {
  it('records sent datagrams as copies', async () => {
    const socket = new FakeUdpSocket();
    const data = Uint8Array.of(1, 2, 3);

    await socket.send(data, 5351, '192.168.1.1');
    data[0] = 99;

    expect(socket.sent).toEqual([
      { data: Uint8Array.of(1, 2, 3), port: 5351, address: '192.168.1.1' },
    ]);
  });

  it('delivers received messages to every listener', () => {
    const socket = new FakeUdpSocket();
    const first = vi.fn();
    const second = vi.fn();
    socket.onMessage(first);
    socket.onMessage(second);

    socket.receive(reply);

    expect(first).toHaveBeenCalledWith(reply);
    expect(second).toHaveBeenCalledWith(reply);
  });

  it('stops delivering to a listener once it unsubscribes', () => {
    const socket = new FakeUdpSocket();
    const listener = vi.fn();
    const unsubscribe = socket.onMessage(listener);

    unsubscribe();
    socket.receive(reply);

    expect(listener).not.toHaveBeenCalled();
    expect(socket.listenerCount).toBe(0);
  });

  it('rejects sends after close and drops listeners', async () => {
    const socket = new FakeUdpSocket();
    const listener = vi.fn();
    socket.onMessage(listener);

    socket.close();
    socket.receive(reply);

    expect(socket.closed).toBe(true);
    expect(listener).not.toHaveBeenCalled();
    await expect(socket.send(Uint8Array.of(1), 1, '127.0.0.1')).rejects.toMatchObject({
      code: 'NETWORK_ERROR',
    });
  });
});

describe('FakeNetworkTransport', () => {
  it('hands out a distinct fake socket per open and remembers the options', async () => {
    const transport = new FakeNetworkTransport();

    const a = await transport.openUdpSocket({ localAddress: '192.168.1.20' });
    const b = await transport.openUdpSocket({ localAddress: '10.0.0.5', localPort: 5350 });

    expect(a).not.toBe(b);
    expect(transport.sockets).toEqual([a, b]);
    expect(transport.socketOptions).toEqual([
      { localAddress: '192.168.1.20' },
      { localAddress: '10.0.0.5', localPort: 5350 },
    ]);
  });

  it('replays scripted HTTP outcomes in order and records requests', async () => {
    const transport = new FakeNetworkTransport();
    const ok: HttpResponse = { status: 200, headers: {}, body: '<root/>' };
    transport.queueHttpResponse(ok);
    transport.queueHttpResponse(new Error('connection reset'));

    await expect(transport.httpRequest({ method: 'GET', url: 'http://gw/desc.xml' })).resolves.toBe(
      ok,
    );
    await expect(transport.httpRequest({ method: 'POST', url: 'http://gw/ctl' })).rejects.toThrow(
      'connection reset',
    );
    expect(transport.httpRequests.map((request) => request.url)).toEqual([
      'http://gw/desc.xml',
      'http://gw/ctl',
    ]);
  });

  it('rejects an unscripted HTTP request so a missing script is noticed', async () => {
    const transport = new FakeNetworkTransport();

    await expect(transport.httpRequest({ method: 'GET', url: 'http://gw/x' })).rejects.toThrow(
      'no scripted HTTP response for GET http://gw/x',
    );
  });
});

describe('FakeClock', () => {
  it('starts at the given time and only moves when advanced', () => {
    const clock = new FakeClock(1000);

    expect(clock.nowMs()).toBe(1000);
    expect(clock.nowMs()).toBe(1000);

    clock.advanceMs(250);

    expect(clock.nowMs()).toBe(1250);
  });

  it('defaults to zero and refuses to move backwards', () => {
    const clock = new FakeClock();

    expect(clock.nowMs()).toBe(0);
    expect(() => {
      clock.advanceMs(-1);
    }).toThrow(RangeError);
  });
});
