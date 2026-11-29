import { describe, expect, it } from 'vitest';
import { detectGatewayReset, epochObservationOf, type PortMapping } from '../src/index.js';

const previous = { epochSeconds: 1000, observedAtMs: 0 };

describe('detectGatewayReset', () => {
  it.each([
    ['normal progress at the same rate', 100_000, 1100, false],
    ['progress slower than real time but within the 7/8 estimate', 100_000, 1090, false],
    ['exactly 2 seconds under the estimate', 100_000, 1085.5, false],
    ['just over 2 seconds under the estimate', 100_000, 1085, true],
    ['a gateway that restarted a minute ago', 100_000, 60, true],
    ['no time elapsed and the epoch unchanged', 0, 1000, false],
    ['no time elapsed and the epoch 2 seconds lower', 0, 998, false],
    ['no time elapsed and the epoch 3 seconds lower', 0, 997, true],
  ])('%s', (_name, elapsedMs, epochSeconds, expected) => {
    expect(detectGatewayReset(previous, { epochSeconds, observedAtMs: elapsedMs })).toBe(expected);
  });

  it('treats a local clock that went backwards as no time elapsed', () => {
    const later = { epochSeconds: 1000, observedAtMs: 500_000 };

    expect(detectGatewayReset(later, { epochSeconds: 1000, observedAtMs: 100_000 })).toBe(false);
    expect(detectGatewayReset(later, { epochSeconds: 990, observedAtMs: 100_000 })).toBe(true);
  });
});

describe('epochObservationOf', () => {
  const mapping: PortMapping = {
    id: 'nat-pmp/192.168.1.1/TCP/8080',
    natProtocol: 'nat-pmp',
    target: { interfaceAddress: '192.168.1.20', gatewayAddress: '192.168.1.1' },
    protocol: 'TCP',
    internalPort: 8080,
    externalPort: 8080,
    lifetimeSeconds: 3600,
    createdAtMs: 42_000,
    expiresAtMs: 3_642_000,
    protocolData: { gatewayEpochSeconds: '777' },
  };

  it('reads the epoch and the local time it was observed', () => {
    expect(epochObservationOf(mapping)).toEqual({ epochSeconds: 777, observedAtMs: 42_000 });
  });

  it('returns undefined when the epoch is missing, malformed, or the mapping is not NAT-PMP', () => {
    const withoutData: PortMapping = {
      ...mapping,
      protocolData: undefined,
    } as unknown as PortMapping;

    expect(epochObservationOf(withoutData)).toBeUndefined();
    expect(epochObservationOf({ ...mapping, protocolData: {} })).toBeUndefined();
    expect(
      epochObservationOf({ ...mapping, protocolData: { gatewayEpochSeconds: 'soon' } }),
    ).toBeUndefined();
    expect(
      epochObservationOf({ ...mapping, protocolData: { gatewayEpochSeconds: '-5' } }),
    ).toBeUndefined();
    expect(epochObservationOf({ ...mapping, natProtocol: 'upnp' })).toBeUndefined();
  });
});
