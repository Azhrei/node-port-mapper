import { describe, expect, it } from 'vitest';
import { parseMemento, PortMappingError, type MappingMemento } from '../src/index.js';
import type { PortMapping } from '../src/types/mapping.js';

const mapping: PortMapping = {
  id: 'pcp/192.168.1.1/TCP/8080',
  natProtocol: 'pcp',
  target: { interfaceAddress: '192.168.1.20', gatewayAddress: '192.168.1.1' },
  protocol: 'TCP',
  internalPort: 8080,
  externalPort: 8080,
  externalAddress: '203.0.113.7',
  lifetimeSeconds: 3600,
  createdAtMs: 1_000,
  expiresAtMs: 3_601_000,
  description: 'my app',
  protocolData: { nonce: 'aabbccddeeff001122334455', gatewayEpochSeconds: '42' },
};

const memento: MappingMemento = {
  version: 1,
  instanceId: '0123456789abcdef0123456789abcdef',
  createdAtMs: 2_000,
  mappings: [mapping],
  links: { 'pcp/192.168.1.1/TCP/7000': mapping.id },
};

function clone(): Record<string, unknown> {
  return JSON.parse(JSON.stringify(memento)) as Record<string, unknown>;
}

function withMapping(change: (value: Record<string, unknown>) => void): unknown {
  const value = clone();
  change((value['mappings'] as Record<string, unknown>[])[0] ?? {});
  return value;
}

describe('parseMemento', () => {
  it('round trips a snapshot through JSON', () => {
    expect(parseMemento(JSON.parse(JSON.stringify(memento)))).toEqual(memento);
  });

  it('accepts an empty snapshot and a mapping with no optional fields', () => {
    expect(parseMemento({ ...clone(), mappings: [], links: {} }).mappings).toEqual([]);
    const bare = withMapping((value) => {
      delete value['externalAddress'];
      delete value['description'];
      delete value['protocolData'];
    });
    const parsed = parseMemento(bare).mappings[0];
    expect(parsed).toBeDefined();
    expect(Object.keys(parsed ?? {})).not.toContain('description');
  });

  it.each([
    ['links that are not an object', { ...clone(), links: [] }, /links must be an object/],
    ['no links', { ...clone(), links: undefined }, /links must be an object/],
    [
      'a link to nothing',
      { ...clone(), links: { old: 'missing' } },
      /point at the id of a mapping/,
    ],
    ['a link to a non-string', { ...clone(), links: { old: 5 } }, /point at the id of a mapping/],
    [
      'a link that is itself a mapping id',
      { ...clone(), links: { [mapping.id]: mapping.id } },
      /also the id of a mapping/,
    ],
    ['an empty link id', { ...clone(), links: { '': mapping.id } }, /empty or oversized/],
  ])('rejects %s', (_name, value, message) => {
    expect(() => parseMemento(value)).toThrow(message);
  });

  it('keeps a link named like an object prototype key as plain data', () => {
    const value = clone();
    value['links'] = JSON.parse(`{"__proto__": "${mapping.id}"}`) as Record<string, string>;

    const parsed = parseMemento(value);

    expect(Object.keys(parsed.links)).toEqual(['__proto__']);
    expect(Object.getPrototypeOf(parsed.links)).toBe(Object.prototype);
  });

  it('accepts a permanent mapping (lifetime 0) and the largest lifetime', () => {
    expect(parseMemento(withMapping((v) => (v['lifetimeSeconds'] = 0)))).toBeDefined();
    expect(parseMemento(withMapping((v) => (v['lifetimeSeconds'] = 4294967295)))).toBeDefined();
  });

  it('drops fields it does not know', () => {
    const extra = withMapping((value) => {
      value['surprise'] = 1;
    }) as Record<string, unknown>;
    extra['alsoUnknown'] = true;

    const parsed = parseMemento(extra);

    expect(parsed).toEqual(memento);
    expect(parsed).not.toHaveProperty('alsoUnknown');
  });

  it.each([
    ['null', null, /object/],
    ['an array', [], /object/],
    ['a string', 'x', /object/],
    ['version 2', { ...clone(), version: 2 }, /version/],
    ['no version', { ...clone(), version: undefined }, /version/],
    ['a short instance id', { ...clone(), instanceId: 'abc' }, /instanceId/],
    ['an upper case instance id', { ...clone(), instanceId: 'A'.repeat(32) }, /instanceId/],
    ['a negative time', { ...clone(), createdAtMs: -1 }, /createdAtMs/],
    ['a fractional time', { ...clone(), createdAtMs: 1.5 }, /createdAtMs/],
    ['a time that is text', { ...clone(), createdAtMs: '5' }, /createdAtMs/],
    ['mappings that are not an array', { ...clone(), mappings: {} }, /mappings must be an array/],
    ['too many mappings', { ...clone(), mappings: new Array(10_001).fill(mapping) }, /more than/],
    ['a mapping that is not an object', { ...clone(), mappings: [5] }, /mappings\[0\]/],
    ['the same id twice', { ...clone(), mappings: [mapping, mapping] }, /appears twice/],
  ])('rejects %s', (_name, value, message) => {
    expect(() => parseMemento(value)).toThrow(message);
  });

  it.each([
    ['id', ''],
    ['id', 7],
    ['natProtocol', 'ssh'],
    ['natProtocol', 3],
    ['protocol', 'ICMP'],
    ['protocol', 'tcp'],
    ['internalPort', 0],
    ['internalPort', 65536],
    ['internalPort', 80.5],
    ['externalPort', '80'],
    ['externalPort', null],
    ['lifetimeSeconds', -1],
    ['lifetimeSeconds', 4294967296],
    ['createdAtMs', Number.NaN],
    ['expiresAtMs', Number.POSITIVE_INFINITY],
    ['expiresAtMs', 2 ** 60],
    ['externalAddress', 7],
    ['description', {}],
    ['target', 'x'],
    ['target', { interfaceAddress: '1.2.3.4' }],
    ['target', { interfaceAddress: '', gatewayAddress: '1.2.3.4' }],
    ['protocolData', 'x'],
    ['protocolData', { nonce: 5 }],
    ['id', 'x'.repeat(5000)],
  ])('rejects a mapping whose %s is %j', (field, bad) => {
    const value = withMapping((m) => {
      m[field] = bad;
    });

    expect(() => parseMemento(value)).toThrow(PortMappingError);
    expect(() => parseMemento(value)).toThrow(/mappings\[0\]/);
  });

  it('rejects protocol data with too many entries', () => {
    const data = Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`k${String(i)}`, 'v']));

    expect(() => parseMemento(withMapping((m) => (m['protocolData'] = data)))).toThrow(
      /more than 64/,
    );
  });

  it('only ever throws PortMappingError with INVALID_ARGUMENT', () => {
    for (const bad of [
      undefined,
      1,
      true,
      'x',
      [],
      {},
      { version: 1 },
      { version: 1, instanceId: 5 },
    ]) {
      try {
        parseMemento(bad);
        expect.unreachable();
      } catch (error) {
        expect(error).toBeInstanceOf(PortMappingError);
        expect(error).toMatchObject({ code: 'INVALID_ARGUMENT' });
      }
    }
  });
});
