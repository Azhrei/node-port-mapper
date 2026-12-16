import { describe, expect, it } from 'vitest';
import { DiagnosticsCollector } from '../src/diagnostics/collector.js';
import { RingBufferSink } from '../src/diagnostics/ring-buffer-sink.js';
import { TracingTransport } from '../src/diagnostics/tracing-transport.js';
import type { TraceEntry } from '../src/diagnostics/trace-entry.js';
import { FakeClock } from './doubles/fake-clock.js';
import { FakeNetworkTransport } from './doubles/fake-network-transport.js';

function note(seq: number): TraceEntry {
  return { seq, atMs: seq, kind: 'note', source: 't', message: `m${String(seq)}` };
}

describe('RingBufferSink', () => {
  it('drops the oldest entries beyond maxEntries and counts them', () => {
    const sink = new RingBufferSink({ maxEntries: 3, maxBytes: 1_000_000, maxPinned: 2 });
    for (let seq = 1; seq <= 5; seq += 1) sink.record(note(seq));
    const { entries, dropped } = sink.snapshot();
    expect(entries.map((entry) => entry.seq)).toEqual([3, 4, 5]);
    expect(dropped).toBe(2);
  });

  it('drops by size', () => {
    const size = JSON.stringify(note(1)).length;
    const sink = new RingBufferSink({ maxEntries: 100, maxBytes: size * 2 + 1, maxPinned: 2 });
    for (let seq = 1; seq <= 4; seq += 1) sink.record(note(seq));
    expect(sink.snapshot().entries.map((entry) => entry.seq)).toEqual([3, 4]);
  });

  it('never drops pinned entries and merges them in order', () => {
    const sink = new RingBufferSink({ maxEntries: 2, maxBytes: 1_000_000, maxPinned: 1 });
    expect(sink.pin(note(1))).toBe(true);
    expect(sink.pin(note(2))).toBe(false);
    for (let seq = 3; seq <= 6; seq += 1) sink.record(note(seq));
    expect(sink.snapshot().entries.map((entry) => entry.seq)).toEqual([1, 5, 6]);
  });
});

describe('DiagnosticsCollector', () => {
  it('stamps entries and attributes them to the current gateway', () => {
    const clock = new FakeClock(1000);
    const collector = new DiagnosticsCollector({ clock });
    collector.setGateway('192.168.1.1');
    collector.note('x', 'hello');
    clock.advanceMs(5);
    collector.note('x', 'again');
    const { entries } = collector.snapshot();
    expect(entries.map((entry) => [entry.seq, entry.atMs, entry.gateway])).toEqual([
      [0, 1000, '192.168.1.1'],
      [1, 1005, '192.168.1.1'],
    ]);
  });

  it('pins the first entries of each gateway', () => {
    const collector = new DiagnosticsCollector({
      clock: new FakeClock(),
      buffer: { maxEntries: 2 },
    });
    collector.setGateway('10.0.0.1');
    for (let index = 0; index < 20; index += 1) collector.note('x', `n${String(index)}`);
    const messages = collector
      .snapshot()
      .entries.map((entry) => (entry.kind === 'note' ? entry.message : ''));
    expect(messages).toContain('n0');
    expect(messages).toContain('n7');
    expect(messages).not.toContain('n8');
    expect(messages).toContain('n19');
  });

  it('keeps identity and survives a failing extra sink', () => {
    const collector = new DiagnosticsCollector({
      clock: new FakeClock(),
      sinks: [
        {
          record: () => {
            throw new Error('disk full');
          },
        },
      ],
    });
    collector.identity('10.0.0.1', { natProtocol: 'upnp', modelName: 'X1' });
    expect(collector.identityOf('10.0.0.1')?.modelName).toBe('X1');
    expect(collector.snapshot().entries).toHaveLength(1);
  });

  it('scoped views attribute entries to their gateway', () => {
    const collector = new DiagnosticsCollector({ clock: new FakeClock() });
    collector.scoped('10.0.0.2').note('x', 'there');
    expect(collector.snapshot().entries[0]?.gateway).toBe('10.0.0.2');
  });
});

describe('TracingTransport', () => {
  function setup() {
    const clock = new FakeClock(50);
    const collector = new DiagnosticsCollector({ clock });
    const inner = new FakeNetworkTransport();
    const transport = new TracingTransport(inner, collector, { clock, maxBodyBytes: 4 });
    return { collector, inner, transport };
  }

  it('records the life of a socket without changing it', async () => {
    const { collector, inner, transport } = setup();
    const socket = await transport.openUdpSocket({ localAddress: '192.168.1.5' });
    const received: Uint8Array[] = [];
    socket.onMessage((message) => received.push(message.data));
    await socket.send(Uint8Array.of(1, 2, 3, 4, 5, 6), 5351, '192.168.1.1');
    inner.sockets[0]?.receive({ data: Uint8Array.of(9, 8), address: '192.168.1.1', port: 5351 });
    socket.close();
    expect(received).toHaveLength(1);
    const kinds = collector.snapshot().entries.map((entry) => entry.kind);
    expect(kinds).toEqual(['udp-open', 'udp-send', 'udp-receive', 'udp-close']);
    const send = collector.snapshot().entries[1];
    expect(send).toMatchObject({ bytesHex: '01020304', byteLength: 6, truncated: true });
  });

  it('records http exchanges and failures', async () => {
    const { collector, inner, transport } = setup();
    inner.queueHttpResponse({ status: 200, headers: { server: 'x' }, body: 'abcdefgh' });
    inner.queueHttpResponse(new Error('boom'));
    await transport.httpRequest({ method: 'GET', url: 'http://192.168.1.1/d.xml' });
    await expect(
      transport.httpRequest({ method: 'GET', url: 'http://192.168.1.1/e.xml' }),
    ).rejects.toThrow('boom');
    const kinds = collector.snapshot().entries.map((entry) => entry.kind);
    expect(kinds).toEqual(['http-request', 'http-response', 'http-request', 'http-error']);
    expect(collector.snapshot().entries[1]).toMatchObject({ body: 'abcd', truncated: true });
  });

  it('records a note and rethrows when a socket cannot open', async () => {
    const { collector, inner, transport } = setup();
    inner.failNextOpen(new Error('no route'));
    await expect(transport.openUdpSocket({ localAddress: '192.168.1.5' })).rejects.toThrow(
      'no route',
    );
    expect(collector.snapshot().entries.some((entry) => entry.kind === 'note')).toBe(true);
  });
});
