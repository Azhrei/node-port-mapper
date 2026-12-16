import { describe, expect, it } from 'vitest';
import {
  DiagnosticsCollector,
  PcpClient,
  PortManager,
  StaticGatewayLocator,
} from '../src/index.js';
import type { DiagnosticReport, GatewayTarget } from '../src/index.js';
import { FakeClock } from './doubles/fake-clock.js';
import { FakeNetworkTransport } from './doubles/fake-network-transport.js';
import { FakeProtocolClient, grant } from './doubles/fake-protocol-client.js';
import { FakeRandomSource } from './doubles/fake-random-source.js';
import { announceReply } from './doubles/pcp-packets.js';

const target: GatewayTarget = { interfaceAddress: '192.168.1.20', gatewayAddress: '192.168.1.1' };

function pcpSetup(withNotes: boolean) {
  const clock = new FakeClock(1000);
  const transport = new FakeNetworkTransport();
  const collector = new DiagnosticsCollector({ clock });
  const client = new PcpClient({
    transport,
    clock,
    scheduler: clock,
    random: new FakeRandomSource(),
    ...(withNotes ? { diagnostics: collector } : {}),
  });
  transport.onUdpSend = (_datagram, socket) => {
    socket.receive({ data: Uint8Array.of(1, 2, 3), address: '192.168.1.1', port: 5351 });
    socket.receive({ data: announceReply({ epoch: 1 }), address: '192.168.1.99', port: 5351 });
    socket.receive({ data: announceReply({ epoch: 1 }), address: '192.168.1.1', port: 5351 });
  };
  return { client, collector };
}

describe('client notes', () => {
  it('PCP explains each ignored reply', async () => {
    const { client, collector } = pcpSetup(true);
    expect(await client.probe(target)).toBe(true);
    const messages = collector
      .snapshot()
      .entries.map((entry) => (entry.kind === 'note' ? entry.message : ''));
    expect(messages).toContain('ignored a reply that is not a valid PCP response');
    expect(messages).toContain('ignored a reply from another source');
  });

  it('PCP behaves the same without a collector', async () => {
    const { client, collector } = pcpSetup(false);
    expect(await client.probe(target)).toBe(true);
    expect(collector.snapshot().entries).toHaveLength(0);
  });
});

describe('PortManager notes and reports', () => {
  function managerSetup() {
    const clock = new FakeClock(1000);
    const collector = new DiagnosticsCollector({ clock });
    const fake = new FakeProtocolClient('pcp', clock);
    const manager = new PortManager({
      transport: new FakeNetworkTransport(),
      clock,
      scheduler: clock,
      random: new FakeRandomSource(),
      locator: new StaticGatewayLocator(target),
      clients: [fake],
      protocols: ['pcp'],
      diagnostics: collector,
    });
    return { clock, collector, fake, manager };
  }

  function messages(collector: DiagnosticsCollector): string[] {
    return collector
      .snapshot()
      .entries.map((entry) => (entry.kind === 'note' ? entry.message : ''));
  }

  it('records the gateway and the selection', async () => {
    const { collector, manager } = managerSetup();
    await manager.start();
    const first = collector.snapshot().entries[0];
    expect(first).toMatchObject({ kind: 'note', source: 'manager', gateway: '192.168.1.1' });
    await manager.stop({ removeMappings: false });
  });

  it('notes a lease shorter than requested and a different port', async () => {
    const { clock, collector, fake, manager } = managerSetup();
    fake.addHandler = (t, request) =>
      Promise.resolve({ ...grant(clock, 'pcp', t, request, 41000), lifetimeSeconds: 100 });
    await manager.start();
    await manager.addMapping({
      internalPort: 8080,
      externalPort: 8080,
      protocol: 'TCP',
      lifetimeSeconds: 3600,
    });
    const all = messages(collector).join('\n');
    expect(all).toContain('granted 100 seconds, 3600 requested');
    expect(all).toContain('granted external port 41000, 8080 suggested');
    await manager.stop({ removeMappings: false });
  });

  it('emits a redacted report when a renewal fails', async () => {
    const { clock, fake, manager } = managerSetup();
    const reports: DiagnosticReport[] = [];
    manager.subscribe((event) => {
      if (event.type === 'diagnostic-report') reports.push(event.report);
    });
    await manager.start();
    await manager.addMapping({ internalPort: 8080, protocol: 'TCP', lifetimeSeconds: 3600 });
    fake.renewHandler = () => Promise.reject(new Error('nope'));
    await clock.advanceMsAsync(3_600_000);
    expect(reports.length).toBeGreaterThan(0);
    expect(JSON.stringify(reports[0])).not.toContain('192.168.1.1');
    expect(JSON.stringify(manager.getDiagnostics({ redaction: 'none' }))).toContain('192.168.1.1');
    await manager.stop({ removeMappings: false });
  });

  it('has no report without a collector', () => {
    const clock = new FakeClock(1000);
    const manager = new PortManager({
      transport: new FakeNetworkTransport(),
      clock,
      scheduler: clock,
      random: new FakeRandomSource(),
      locator: new StaticGatewayLocator(target),
      clients: [new FakeProtocolClient('pcp', clock)],
      protocols: ['pcp'],
    });
    expect(manager.getDiagnostics()).toBeUndefined();
  });
});
