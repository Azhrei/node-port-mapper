import { PortMappingError, PortMappingErrorCode } from '../errors/port-mapping-error.js';
import type { GatewayTarget } from '../types/gateway.js';

/**
 * Finds the interface and gateway a `PortManager` works against. Node has no portable way to
 * read the default route, so this is a seam. An operating system locator can be added later
 * without touching the manager.
 */
export interface GatewayLocator {
  locate(options?: { readonly signal?: AbortSignal }): Promise<GatewayTarget>;

  /**
   * Every gateway the machine could use, best first, for tools that diagnose a host with more
   * than one. Optional: a locator that cannot list them is treated as having just the one
   * `locate` returns.
   */
  locateAll?(options?: { readonly signal?: AbortSignal }): Promise<readonly GatewayTarget[]>;
}

/** A locator that always returns the target it was given. */
export class StaticGatewayLocator implements GatewayLocator {
  private readonly target: GatewayTarget;

  constructor(target: GatewayTarget) {
    for (const [name, value] of Object.entries(target)) {
      if (typeof value !== 'string' || value.length === 0) {
        throw new PortMappingError(
          PortMappingErrorCode.INVALID_ARGUMENT,
          `${name} must be a non-empty string`,
        );
      }
    }
    this.target = {
      interfaceAddress: target.interfaceAddress,
      gatewayAddress: target.gatewayAddress,
    };
  }

  locate(): Promise<GatewayTarget> {
    return Promise.resolve({ ...this.target });
  }

  locateAll(): Promise<readonly GatewayTarget[]> {
    return Promise.resolve([{ ...this.target }]);
  }
}
