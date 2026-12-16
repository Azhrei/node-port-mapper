import { describe, expect, it } from 'vitest';
import {
  DEFAULT_DIAGNOSTICS_CONFIG,
  PortMappingError,
  loadDiagnosticsConfig,
  parseDiagnosticsConfig,
} from '../src/index.js';
import { FakeFileApi } from './doubles/fake-file-api.js';

describe('parseDiagnosticsConfig', () => {
  it('fills every default from an empty object', () => {
    expect(parseDiagnosticsConfig({})).toEqual(DEFAULT_DIAGNOSTICS_CONFIG);
  });

  it('keeps what is given and defaults the rest', () => {
    const config = parseDiagnosticsConfig({
      buffer: { maxEntries: 10 },
      fileSink: { enabled: true, retention: { maxGateways: 2 } },
    });
    expect(config.buffer.maxEntries).toBe(10);
    expect(config.buffer.maxBytes).toBe(1_048_576);
    expect(config.fileSink.enabled).toBe(true);
    expect(config.fileSink.retention).toEqual({
      maxAgeDays: 14,
      maxFilesPerGateway: 10,
      maxGateways: 2,
    });
  });

  it('adds a service and selects it', () => {
    const config = parseDiagnosticsConfig({
      reachability: {
        enabled: true,
        service: 'mine',
        services: {
          mine: { kind: 'echoip-port', url: 'http://10.1.1.1:8080/port/', minIntervalSeconds: 5 },
        },
      },
    });
    expect(config.reachability.service).toBe('mine');
    expect(Object.keys(config.reachability.services)).toEqual(['ifconfig.co', 'mine']);
  });

  it.each([
    [{ buffre: {} }, 'buffre'],
    [{ buffer: { maxEntrys: 1 } }, 'buffer.maxEntrys'],
    [{ fileSink: { retention: { days: 1 } } }, 'fileSink.retention.days'],
    [{ buffer: { maxEntries: 0 } }, 'buffer.maxEntries'],
    [{ buffer: { maxEntries: 1.5 } }, 'buffer.maxEntries'],
    [{ buffer: { maxEntries: '5' } }, 'buffer.maxEntries'],
    [{ redaction: 'some' }, 'redaction'],
    [{ version: 2 }, 'version'],
    [{ fileSink: { baseName: '../x' } }, 'fileSink.baseName'],
    [{ fileSink: { enabled: 'yes' } }, 'fileSink.enabled'],
    [{ reachability: { service: 'nope' } }, 'reachability.service'],
    [
      { reachability: { services: { a: { kind: 'x', url: 'https://a/' } } } },
      'reachability.services.a.kind',
    ],
    [
      { reachability: { services: { a: { kind: 'echoip-port', url: 'ftp://a/' } } } },
      'reachability.services.a.url',
    ],
  ])('rejects %j naming %s', (value, key) => {
    expect(() => parseDiagnosticsConfig(value)).toThrow(PortMappingError);
    expect(() => parseDiagnosticsConfig(value)).toThrow(key);
  });

  it('rejects something that is not an object', () => {
    expect(() => parseDiagnosticsConfig([])).toThrow('config');
    expect(() => parseDiagnosticsConfig(null)).toThrow('config');
  });
});

describe('loadDiagnosticsConfig', () => {
  it('gives the defaults for a missing file', async () => {
    const files = new FakeFileApi();
    expect(await loadDiagnosticsConfig(files, '/c.json')).toEqual(DEFAULT_DIAGNOSTICS_CONFIG);
  });

  it('reads a file', async () => {
    const files = new FakeFileApi();
    files.files.set('/c.json', '{"buffer":{"maxPinned":5}}');
    expect((await loadDiagnosticsConfig(files, '/c.json')).buffer.maxPinned).toBe(5);
  });

  it('rejects bad JSON and bad content', async () => {
    const files = new FakeFileApi();
    files.files.set('/c.json', '{oops');
    await expect(loadDiagnosticsConfig(files, '/c.json')).rejects.toThrow('not valid JSON');
    files.files.set('/c.json', '{"nope":1}');
    await expect(loadDiagnosticsConfig(files, '/c.json')).rejects.toThrow('nope');
  });
});
