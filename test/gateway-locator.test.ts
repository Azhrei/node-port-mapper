import { describe, expect, expectTypeOf, it } from 'vitest';
import { StaticGatewayLocator, type GatewayLocator } from '../src/index.js';

describe('StaticGatewayLocator', () => {
  const target = { interfaceAddress: '192.168.1.20', gatewayAddress: '192.168.1.1' };

  it('satisfies GatewayLocator', () => {
    expectTypeOf<StaticGatewayLocator>().toExtend<GatewayLocator>();
  });

  it('returns the configured target, as a copy', async () => {
    const locator = new StaticGatewayLocator(target);

    const first = await locator.locate();
    const second = await locator.locate();

    expect(first).toEqual(target);
    expect(first).not.toBe(second);
  });

  it('is not changed by later edits to the object it was given', async () => {
    const mutable = { ...target };
    const locator = new StaticGatewayLocator(mutable);
    mutable.gatewayAddress = '10.0.0.1';

    expect((await locator.locate()).gatewayAddress).toBe('192.168.1.1');
  });

  it.each([
    [{ interfaceAddress: '', gatewayAddress: '192.168.1.1' }, 'interfaceAddress'],
    [{ interfaceAddress: '192.168.1.20', gatewayAddress: '' }, 'gatewayAddress'],
  ])('rejects an empty address %#', (bad, name) => {
    expect(() => new StaticGatewayLocator(bad)).toThrow(name);
  });
});
