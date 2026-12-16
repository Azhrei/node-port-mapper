import { describe, expect, it } from 'vitest';
import { Redactor, classifyAddress } from '../src/diagnostics/redaction.js';
import type { TraceEntry } from '../src/diagnostics/trace-entry.js';
import { toPcpBytes } from '../src/protocols/pcp/ip-address.js';

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');
const utf = (text: string): string => Buffer.from(text, 'utf8').toString('hex');

describe('classifyAddress', () => {
  it.each([
    ['192.168.1.1', 'private'],
    ['10.1.2.3', 'private'],
    ['172.20.0.1', 'private'],
    ['100.72.1.1', 'cgnat'],
    ['169.254.1.1', 'link-local'],
    ['127.0.0.1', 'loopback'],
    ['0.0.0.0', 'unspecified'],
    ['239.255.255.250', 'multicast'],
    ['8.8.4.4', 'global'],
    ['fe80::1%eth0', 'link-local'],
    ['fd12::1', 'private'],
    ['::1', 'loopback'],
    ['ff02::c', 'multicast'],
    ['2a02:1234::1', 'global'],
  ])('%s is %s', (address, kind) => {
    expect(classifyAddress(address)).toBe(kind);
  });

  it('returns undefined for text that is not an address', () => {
    expect(classifyAddress('router')).toBeUndefined();
    expect(classifyAddress('999.1.1.1')).toBeUndefined();
  });
});

describe('Redactor text', () => {
  it('uses stable placeholders that keep the kind', () => {
    const redactor = new Redactor();
    const out = redactor.text('from 192.168.1.1 to 8.8.4.4 and 192.168.1.1 via 100.64.0.9');
    expect(out).toBe('from private-1 to global-1 and private-1 via cgnat-1');
  });

  it('keeps loopback, unspecified and multicast addresses', () => {
    const out = new Redactor().text('127.0.0.1 0.0.0.0 239.255.255.250');
    expect(out).toBe('127.0.0.1 0.0.0.0 239.255.255.250');
  });

  it('replaces IPv6 addresses, dropping the zone', () => {
    const redactor = new Redactor();
    expect(redactor.text('gw fe80::1%eth0 and 2a02:1234::5')).toBe('gw link-local-1 and global-1');
  });

  it('does not mistake version numbers or times for addresses', () => {
    const out = new Redactor().text('Linux/5.10 UPnP/1.1 miniupnpd/2.1 at 12:30:45');
    expect(out).toBe('Linux/5.10 UPnP/1.1 miniupnpd/2.1 at 12:30:45');
  });

  it('replaces MACs, UUIDs, serials and mapping descriptions', () => {
    const redactor = new Redactor();
    const out = redactor.text(
      '<serialNumber>SN123456</serialNumber><UDN>uuid:abcd-1234-ef</UDN>' +
        '<NewPortMappingDescription>Frank laptop</NewPortMappingDescription> aa:bb:cc:dd:ee:ff',
    );
    expect(out).not.toMatch(/SN123456|abcd|Frank|aa:bb/);
    expect(out).toContain('serial-1');
    expect(out).toContain('uuid-1');
    expect(out).toContain('description-1');
    expect(out).toContain('mac-1');
  });

  it('keeps model and manufacturer, even when they contain digits and dots', () => {
    const out = new Redactor().text(
      '<manufacturer>Acme</manufacturer><modelName>RT-1.2.3.4</modelName><modelNumber>9.8.7.6</modelNumber>',
    );
    expect(out).toContain('RT-1.2.3.4');
    expect(out).toContain('9.8.7.6');
  });

  it('replaces a learned serial wherever it appears', () => {
    const redactor = new Redactor();
    redactor.learn('serial', 'ABC12345');
    expect(redactor.text('device ABC12345 said hi')).toBe('device serial-1 said hi');
  });
});

describe('Redactor entries', () => {
  const base = { seq: 0, atMs: 0, gateway: '192.168.1.1' };

  it('redacts every field of every kind', () => {
    const redactor = new Redactor();
    const entries: TraceEntry[] = [
      { ...base, kind: 'udp-open', socket: 1, localAddress: '192.168.1.50' },
      {
        ...base,
        kind: 'udp-send',
        socket: 1,
        address: '192.168.1.1',
        port: 1900,
        bytesHex: utf('M-SEARCH from 192.168.1.50'),
        byteLength: 26,
        truncated: false,
      },
      {
        ...base,
        kind: 'http-request',
        method: 'POST',
        url: 'http://192.168.1.1:49152/ctl',
        zoneId: 'eth0',
        localAddress: '192.168.1.50',
        headers: { host: '192.168.1.1' },
        body: '<NewInternalClient>192.168.1.50</NewInternalClient>',
        truncated: false,
      },
      {
        ...base,
        kind: 'http-response',
        url: 'http://192.168.1.1:49152/ctl',
        status: 200,
        headers: { server: 'Linux/3.4 UPnP/1.0 miniupnpd/1.9', location: 'http://192.168.1.1/x' },
        body: '<NewExternalIPAddress>8.8.4.4</NewExternalIPAddress>',
        truncated: false,
        elapsedMs: 5,
      },
      {
        ...base,
        kind: 'http-error',
        url: 'http://192.168.1.1/',
        code: 'ECONNRESET',
        message: 'to 192.168.1.1',
        elapsedMs: 1,
      },
      {
        ...base,
        kind: 'note',
        source: 'x',
        message: 'got 8.8.4.4',
        data: { from: ['192.168.1.1'] },
      },
    ];
    const json = JSON.stringify(redactor.entries(entries));
    expect(json).not.toMatch(/192\.168|8\.8\.4\.4|eth0/);
    expect(json).toContain('miniupnpd/1.9');
  });

  it('rewrites addresses in a PCP MAP request and keeps the rest', () => {
    const request = new Uint8Array(60);
    request[0] = 2;
    request[1] = 1;
    request.set(toPcpBytes('192.168.1.50'), 8);
    request.set(toPcpBytes('8.8.4.4'), 44);
    request.set([1, 2, 3, 4], 28);
    const redactor = new Redactor();
    const [entry] = redactor.entries([
      {
        seq: 0,
        atMs: 0,
        kind: 'udp-send',
        socket: 1,
        address: '192.168.1.1',
        port: 5351,
        bytesHex: hex(request),
        byteLength: 60,
        truncated: false,
      },
    ]);
    if (entry?.kind !== 'udp-send') throw new Error('wrong kind');
    const out = Buffer.from(entry.bytesHex, 'hex');
    expect(out.length).toBe(60);
    expect(out.subarray(28, 32)).toEqual(Buffer.from([1, 2, 3, 4]));
    expect(out.subarray(8, 24)).not.toEqual(Buffer.from(request.subarray(8, 24)));
    expect(out.subarray(44, 60)).not.toEqual(Buffer.from(request.subarray(44, 60)));
    expect(entry.bytesHex).not.toContain(hex(toPcpBytes('192.168.1.50')));
  });

  it('rewrites the NAT-PMP external address reply', () => {
    const reply = Uint8Array.of(0, 128, 0, 0, 0, 0, 0, 1, 8, 8, 4, 4);
    const [entry] = new Redactor().entries([
      {
        seq: 0,
        atMs: 0,
        kind: 'udp-receive',
        socket: 1,
        address: '192.168.1.1',
        port: 5351,
        bytesHex: hex(reply),
        byteLength: 12,
        truncated: false,
      },
    ]);
    if (entry?.kind !== 'udp-receive') throw new Error('wrong kind');
    expect(entry.bytesHex.slice(0, 16)).toBe(hex(reply).slice(0, 16));
    expect(entry.bytesHex.slice(16)).not.toBe('08080404');
  });

  it('leaves out the hex of a datagram it does not understand', () => {
    const [entry] = new Redactor().entries([
      {
        seq: 0,
        atMs: 0,
        kind: 'udp-receive',
        socket: 1,
        address: '192.168.1.1',
        port: 5351,
        bytesHex: 'ff00112233',
        byteLength: 5,
        truncated: false,
      },
    ]);
    if (entry?.kind !== 'udp-receive') throw new Error('wrong kind');
    expect(entry.bytesHex).toBe('');
    expect(entry.hexOmitted).toBe(true);
    expect(entry.byteLength).toBe(5);
  });

  it('replaces a serial in earlier entries once the identity is seen', () => {
    const redactor = new Redactor();
    const out = redactor.entries([
      { seq: 0, atMs: 0, kind: 'note', source: 'x', message: 'device ZX99-QQ77 spoke' },
      {
        seq: 1,
        atMs: 1,
        kind: 'note',
        source: 'identity',
        message: 'id',
        data: { serialNumber: 'ZX99-QQ77' },
      },
    ]);
    expect(JSON.stringify(out)).not.toContain('ZX99-QQ77');
  });

  it('summarizes what it replaced', () => {
    const redactor = new Redactor();
    redactor.text('192.168.1.1 8.8.4.4');
    expect(redactor.summary().replaced).toMatchObject({ private: 1, global: 1 });
  });
});
