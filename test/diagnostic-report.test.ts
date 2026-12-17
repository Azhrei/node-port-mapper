import { describe, expect, it } from 'vitest';
import {
  DiagnosticsCollector,
  buildReport,
  formatReport,
  identityFromDescription,
  redactReport,
  renderBytes,
} from '../src/index.js';
import { FakeClock } from './doubles/fake-clock.js';

describe('identityFromDescription', () => {
  it('reads the device fields and the server header', () => {
    const xml = `<root xmlns="urn:schemas-upnp-org:device-1-0"><device>
      <deviceType>urn:schemas-upnp-org:device:InternetGatewayDevice:1</deviceType>
      <friendlyName>Router</friendlyName><manufacturer>Acme</manufacturer>
      <modelName>RT-1</modelName><serialNumber>SN1</serialNumber><UDN>uuid:abc-123</UDN>
    </device></root>`;
    const identity = identityFromDescription(xml, 'Linux UPnP/1.1 miniupnpd/2.0');
    expect(identity).toMatchObject({
      natProtocol: 'upnp',
      server: 'Linux UPnP/1.1 miniupnpd/2.0',
      manufacturer: 'Acme',
      modelName: 'RT-1',
      serialNumber: 'SN1',
      udn: 'uuid:abc-123',
    });
  });
});

describe('buildReport and formatReport', () => {
  function collected() {
    const clock = new FakeClock(5000);
    const collector = new DiagnosticsCollector({ clock });
    collector.setGateway('192.168.1.1');
    collector.identity('192.168.1.1', {
      natProtocol: 'upnp',
      modelName: 'RT-1',
      serialNumber: 'SN-98765',
    });
    collector.note('x', 'reply from 192.168.1.1 serial SN-98765');
    return { clock, collector };
  }

  it('pseudonymizes by default and leaves the collector untouched', () => {
    const { clock, collector } = collected();
    const report = buildReport({
      collector,
      clock,
      gateways: [
        {
          gatewayAddress: '192.168.1.1',
          interfaceAddress: '192.168.1.20',
          protocols: [{ natProtocol: 'upnp', answered: true, elapsedMs: 40 }],
          identity: { natProtocol: 'upnp', modelName: 'RT-1', serialNumber: 'SN-98765' },
          externalAddress: '100.64.1.2',
          externalKind: 'cgnat',
          hints: ['the external address 100.64.1.2 is shared'],
        },
      ],
    });
    const text = JSON.stringify({ ...report, redaction: undefined });
    expect(text).not.toMatch(/192\.168|SN-98765|100\.64/);
    expect(text).toContain('RT-1');
    expect(report.redaction.mode).toBe('pseudonymize');
    expect(JSON.stringify(collector.snapshot())).toContain('192.168.1.1');
  });

  it('keeps real values with redaction none', () => {
    const { clock, collector } = collected();
    const report = buildReport({ collector, clock, redaction: 'none' });
    expect(JSON.stringify(report)).toContain('SN-98765');
  });

  it('formats a readable report', () => {
    const { clock, collector } = collected();
    const text = formatReport(buildReport({ collector, clock, libraryVersion: '1.2.3' }));
    expect(text).toContain('@azhrei/node-port-mapper 1.2.3 diagnostic report');
    expect(text).toContain('redaction: pseudonymize');
    expect(text).toContain('trace (');
    expect(text).not.toContain('192.168.1.1');
  });
});

describe('redactReport', () => {
  it('redacts a report that holds real values and leaves a redacted one alone', () => {
    const clock = new FakeClock(0);
    const collector = new DiagnosticsCollector({ clock });
    collector.setGateway('192.168.1.1');
    collector.note('x', 'from 192.168.1.1');
    const raw = buildReport({ collector, clock, redaction: 'none' });
    const redacted = redactReport(raw);
    expect(JSON.stringify({ ...redacted, redaction: 0 })).not.toContain('192.168.1.1');
    expect(redactReport(redacted)).toBe(redacted);
  });
});

describe('renderBytes', () => {
  const hex = (text: string): string => Buffer.from(text, 'latin1').toString('hex');

  it('prints all-ASCII bytes as text with C style escapes', () => {
    expect(renderBytes(hex('M-SEARCH * HTTP/1.1\r\nST: x\r\n\r\n'))).toBe(
      '"M-SEARCH * HTTP/1.1\\r\\nST: x\\r\\n\\r\\n"',
    );
    expect(renderBytes(hex('a\tb\0c\x01"\\'))).toBe('"a\\tb\\0c\\x01\\"\\\\"');
  });

  it('keeps hex when any byte is not ASCII, and for empty input', () => {
    expect(renderBytes('4142ff')).toBe('4142ff');
    expect(renderBytes('')).toBe('');
  });

  it('is used by the text report only', () => {
    const clock = new FakeClock(0);
    const collector = new DiagnosticsCollector({ clock });
    collector.record({
      kind: 'udp-send',
      socket: 1,
      address: '239.255.255.250',
      port: 1900,
      bytesHex: hex('hi\r\n'),
      byteLength: 4,
      truncated: false,
    });
    const report = buildReport({ collector, clock, redaction: 'none' });
    expect(formatReport(report)).toContain('"hi\\r\\n"');
    expect(JSON.stringify(report)).toContain(hex('hi\r\n'));
  });
});
