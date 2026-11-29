import { describe, expect, it } from 'vitest';
import { NodeNetworkTransport, PortMappingError, type UdpMessage } from '../src/index.js';
import { FakeNodeApi } from './doubles/fake-node-api.js';

function setup() {
  const api = new FakeNodeApi();
  const transport = new NodeNetworkTransport({ api });
  return { api, transport };
}

describe('NodeNetworkTransport.openUdpSocket', () => {
  it('binds an IPv4 socket to the interface address on an ephemeral port', async () => {
    const { api, transport } = setup();

    await transport.openUdpSocket({ localAddress: '192.168.1.20' });

    expect(api.socketTypes).toEqual(['udp4']);
    expect(api.sockets[0]?.bound).toEqual({ port: 0, address: '192.168.1.20' });
  });

  it('binds to the requested local port', async () => {
    const { api, transport } = setup();

    await transport.openUdpSocket({ localAddress: '10.0.0.5', localPort: 5350 });

    expect(api.sockets[0]?.bound).toEqual({ port: 5350, address: '10.0.0.5' });
  });

  it('uses an IPv6 socket for an IPv6 address', async () => {
    const { api, transport } = setup();

    await transport.openUdpSocket({ localAddress: 'fe80::1' });

    expect(api.socketTypes).toEqual(['udp6']);
  });

  it('selects the multicast interface and time to live after binding when multicastTtl is given', async () => {
    const { api, transport } = setup();

    await transport.openUdpSocket({ localAddress: '192.168.1.20', multicastTtl: 2 });

    expect(api.sockets[0]?.multicastInterface).toBe('192.168.1.20');
    expect(api.sockets[0]?.multicastTtl).toBe(2);
  });

  it('leaves multicast alone when multicastTtl is omitted', async () => {
    const { api, transport } = setup();

    await transport.openUdpSocket({ localAddress: '192.168.1.20' });

    expect(api.sockets[0]?.multicastInterface).toBeUndefined();
    expect(api.sockets[0]?.multicastTtl).toBeUndefined();
  });

  it.each([0, 256, 1.5, Number.NaN])(
    'rejects multicastTtl %s before creating a socket',
    async (ttl) => {
      const { api, transport } = setup();

      await expect(
        transport.openUdpSocket({ localAddress: '192.168.1.20', multicastTtl: ttl }),
      ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
      expect(api.sockets).toHaveLength(0);
    },
  );

  it('fails with NETWORK_ERROR and closes the socket when the multicast interface cannot be set', async () => {
    const { api, transport } = setup();
    const cause = new Error('ENODEV');
    api.onCreateSocket = (socket) => {
      socket.multicastThrows = cause;
    };

    await expect(
      transport.openUdpSocket({ localAddress: '192.168.1.20', multicastTtl: 2 }),
    ).rejects.toMatchObject({ code: 'NETWORK_ERROR', cause });
    expect(api.sockets[0]?.closeCalls).toBe(1);
  });

  it('rejects an address that is not an IP address before creating a socket', async () => {
    const { api, transport } = setup();

    await expect(transport.openUdpSocket({ localAddress: 'router.local' })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT',
    });
    expect(api.sockets).toHaveLength(0);
  });

  it('rejects with NETWORK_ERROR and the cause when binding fails, and closes the socket', async () => {
    const { api, transport } = setup();
    const cause = new Error('EADDRNOTAVAIL');
    api.onCreateSocket = (socket) => {
      socket.bindError = cause;
    };

    await expect(transport.openUdpSocket({ localAddress: '192.168.1.20' })).rejects.toMatchObject({
      code: 'NETWORK_ERROR',
      cause,
    });
    expect(api.sockets[0]?.closeCalls).toBe(1);
    // A second error after the failure must not crash the process.
    expect(() => api.sockets[0]?.emit('error', new Error('again'))).not.toThrow();
  });

  it('treats a bind that throws synchronously like a failed bind', async () => {
    const { api, transport } = setup();
    api.onCreateSocket = (socket) => {
      socket.bindThrows = new Error('ERR_SOCKET_BAD_PORT');
    };

    await expect(
      transport.openUdpSocket({ localAddress: '192.168.1.20', localPort: 70000 }),
    ).rejects.toMatchObject({ code: 'NETWORK_ERROR' });
    expect(api.sockets[0]?.closeCalls).toBe(1);
  });

  it('rejects with NETWORK_ERROR when the socket cannot be created', async () => {
    const { api, transport } = setup();
    const cause = new Error('EMFILE');
    api.createSocketThrows = cause;

    await expect(transport.openUdpSocket({ localAddress: '192.168.1.20' })).rejects.toMatchObject({
      code: 'NETWORK_ERROR',
      cause,
    });
  });
});

describe('NodeUdpSocket', () => {
  async function open() {
    const { api, transport } = setup();
    const socket = await transport.openUdpSocket({ localAddress: '192.168.1.20' });
    const fake = api.sockets[0];
    if (fake === undefined) {
      throw new Error('no fake socket');
    }
    return { socket, fake };
  }

  it('sends a datagram to the given port and address', async () => {
    const { socket, fake } = await open();

    await socket.send(Uint8Array.of(1, 2, 3), 5351, '192.168.1.1');

    expect(fake.sent).toEqual([
      { data: Uint8Array.of(1, 2, 3), port: 5351, address: '192.168.1.1' },
    ]);
  });

  it('rejects with NETWORK_ERROR when the send reports an error', async () => {
    const { socket, fake } = await open();
    const cause = new Error('ENETUNREACH');
    fake.sendError = cause;

    await expect(socket.send(Uint8Array.of(1), 5351, '192.168.1.1')).rejects.toMatchObject({
      code: 'NETWORK_ERROR',
      cause,
    });
  });

  it('rejects with NETWORK_ERROR when the send throws synchronously', async () => {
    const { socket, fake } = await open();
    fake.sendThrows = new Error('ERR_SOCKET_BAD_PORT');

    await expect(socket.send(Uint8Array.of(1), 99999, '192.168.1.1')).rejects.toBeInstanceOf(
      PortMappingError,
    );
  });

  it('keeps the process alive when an error arrives after binding, and fails the next send', async () => {
    const { socket, fake } = await open();
    const cause = new Error('ECONNRESET');

    expect(() => fake.emit('error', cause)).not.toThrow();

    await expect(socket.send(Uint8Array.of(1), 1, '192.168.1.1')).rejects.toMatchObject({
      code: 'NETWORK_ERROR',
      cause,
    });
  });

  it('rejects a send after close', async () => {
    const { socket } = await open();
    socket.close();

    await expect(socket.send(Uint8Array.of(1), 1, '192.168.1.1')).rejects.toMatchObject({
      code: 'NETWORK_ERROR',
    });
  });

  it('delivers datagrams with a copy of the bytes, the source address, and the port', async () => {
    const { socket, fake } = await open();
    const received: UdpMessage[] = [];
    socket.onMessage((message) => received.push(message));
    const source = Uint8Array.of(9, 8, 7);

    fake.deliver(source, '192.168.1.1', 5351);
    source[0] = 0;

    expect(received).toHaveLength(1);
    expect(received[0]).toEqual({
      data: Uint8Array.of(9, 8, 7),
      address: '192.168.1.1',
      port: 5351,
    });
    expect(received[0]?.data).not.toBeInstanceOf(Buffer);
  });

  it('stops delivering to a listener once it is removed', async () => {
    const { socket, fake } = await open();
    const received: UdpMessage[] = [];
    const remove = socket.onMessage((message) => received.push(message));

    fake.deliver(Uint8Array.of(1), 'a', 1);
    remove();
    fake.deliver(Uint8Array.of(2), 'a', 1);

    expect(received).toHaveLength(1);
  });

  it('isolates a listener that throws from the others', async () => {
    const { socket, fake } = await open();
    const received: UdpMessage[] = [];
    socket.onMessage(() => {
      throw new Error('bad listener');
    });
    socket.onMessage((message) => received.push(message));

    expect(() => {
      fake.deliver(Uint8Array.of(1), 'a', 1);
    }).not.toThrow();
    expect(received).toHaveLength(1);
  });

  it('closes once, drops listeners, and ignores a second close', async () => {
    const { socket, fake } = await open();
    const received: UdpMessage[] = [];
    socket.onMessage((message) => received.push(message));

    socket.close();
    socket.close();
    fake.deliver(Uint8Array.of(1), 'a', 1);

    expect(fake.closeCalls).toBe(1);
    expect(received).toHaveLength(0);
    expect(fake.listenerCount('message')).toBe(0);
    // The error listener stays, so a late error cannot crash the process.
    expect(() => fake.emit('error', new Error('late'))).not.toThrow();
  });
});
