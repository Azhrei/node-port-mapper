import { endianness as osEndianness } from 'node:os';
import { PortMappingError, PortMappingErrorCode } from '../errors/port-mapping-error.js';
import type { GatewayLocator } from '../manager/gateway-locator.js';
import { nodeFileApi, type FileApi } from '../manager/json-file-memento-store.js';
import type { GatewayTarget } from '../types/gateway.js';
import { nodeCommandRunner, type CommandRunner } from './command-runner.js';
import {
  nodeInterfaceTable,
  pickInterfaceAddress,
  type InterfaceMap,
  type InterfaceTable,
} from './interface-table.js';
import {
  parseLinuxIPv6Routes,
  parseLinuxRoutes,
  parseMacosRoutes,
  parseWindowsRoutes,
  type Endianness,
  type RouteCandidate,
} from './route-parsers.js';

export interface OsGatewayLocatorOptions {
  /** Defaults to `process.platform`. */
  readonly platform?: NodeJS.Platform;
  /** Runs `netstat` (macOS) and `route` (Windows). Defaults to `execFile`. */
  readonly runner?: CommandRunner;
  /** Reads `/proc` (Linux). Defaults to `node:fs`. */
  readonly files?: Pick<FileApi, 'readText'>;
  /** Defaults to `os.networkInterfaces()`. */
  readonly interfaces?: InterfaceTable;
  /** Address family of the route to find. Defaults to 4. */
  readonly family?: 4 | 6;
  /** Only default routes on this interface are considered. */
  readonly interfaceName?: string;
  /** Byte order of the addresses in `/proc/net/route`. Defaults to `os.endianness()`. */
  readonly endianness?: Endianness;
}

function notFound(message: string, cause?: unknown): PortMappingError {
  return new PortMappingError(PortMappingErrorCode.GATEWAY_NOT_FOUND, message, {
    ...(cause === undefined ? {} : { cause }),
  });
}

/** True for fe80::/10. */
function isLinkLocal(address: string): boolean {
  return /^fe[89ab][0-9a-f]:/i.test(address) && !address.includes('%');
}

/**
 * Finds the default route and the address of its interface by reading the routing table of
 * the operating system. See `design/os-gateway-locator.md`.
 */
export class OsGatewayLocator implements GatewayLocator {
  private readonly platform: NodeJS.Platform;
  private readonly runner: CommandRunner;
  private readonly files: Pick<FileApi, 'readText'>;
  private readonly interfaces: InterfaceTable;
  private readonly family: 4 | 6;
  private readonly interfaceName: string | undefined;
  private readonly endianness: Endianness;

  constructor(options: OsGatewayLocatorOptions = {}) {
    this.platform = options.platform ?? process.platform;
    this.runner = options.runner ?? nodeCommandRunner;
    this.files = options.files ?? nodeFileApi;
    this.interfaces = options.interfaces ?? nodeInterfaceTable;
    this.family = options.family ?? 4;
    this.interfaceName = options.interfaceName;
    this.endianness = options.endianness ?? osEndianness();
    if ((this.family as number) !== 4 && (this.family as number) !== 6) {
      throw new PortMappingError(PortMappingErrorCode.INVALID_ARGUMENT, 'family must be 4 or 6');
    }
  }

  async locate(options: { readonly signal?: AbortSignal } = {}): Promise<GatewayTarget> {
    const [first] = await this.locateAll(options);
    if (first === undefined) {
      throw notFound('no default route was found');
    }
    return first;
  }

  /**
   * Every default route that has an address on its interface, lowest metric first. Routes
   * that lead to the same gateway through the same interface address are listed once.
   * Rejects with `GATEWAY_NOT_FOUND` when there is none.
   */
  async locateAll(options: { readonly signal?: AbortSignal } = {}): Promise<GatewayTarget[]> {
    if (options.signal?.aborted === true) {
      throw new PortMappingError(PortMappingErrorCode.ABORTED, 'locate was aborted', {
        cause: options.signal.reason,
      });
    }
    const candidates = await this.readCandidates(options.signal);
    const interfaces = this.interfaces();
    const found: GatewayTarget[] = [];
    for (const candidate of candidates) {
      const target = this.resolve(candidate, interfaces);
      if (
        target !== undefined &&
        !found.some(
          (other) =>
            other.gatewayAddress === target.gatewayAddress &&
            other.interfaceAddress === target.interfaceAddress,
        )
      ) {
        found.push(target);
      }
    }
    if (found.length > 0) {
      return found;
    }
    const scope = this.interfaceName === undefined ? '' : ` on ${this.interfaceName}`;
    throw notFound(
      candidates.length === 0
        ? `the operating system lists no IPv${String(this.family)} default route${scope}`
        : `no usable IPv${String(this.family)} default route${scope} has an address on its interface`,
    );
  }

  private async readCandidates(signal: AbortSignal | undefined): Promise<RouteCandidate[]> {
    try {
      switch (this.platform) {
        case 'linux': {
          const path = this.family === 4 ? '/proc/net/route' : '/proc/net/ipv6_route';
          const text = (await this.files.readText(path)) ?? '';
          return this.family === 4
            ? parseLinuxRoutes(text, this.endianness)
            : parseLinuxIPv6Routes(text);
        }
        case 'darwin': {
          const text = await this.runner.run(
            'netstat',
            ['-rn', '-f', this.family === 4 ? 'inet' : 'inet6'],
            signal === undefined ? {} : { signal },
          );
          return parseMacosRoutes(text, this.family);
        }
        case 'win32': {
          const text = await this.runner.run(
            'route',
            ['print', this.family === 4 ? '-4' : '-6'],
            signal === undefined ? {} : { signal },
          );
          return parseWindowsRoutes(text, this.family);
        }
        default:
          throw notFound(`reading the default route is not supported on ${this.platform}`);
      }
    } catch (error) {
      if (error instanceof PortMappingError) {
        throw error;
      }
      throw notFound('the routing table could not be read', error);
    }
  }

  /** Turns a candidate into a target, or `undefined` when it does not qualify. */
  private resolve(candidate: RouteCandidate, interfaces: InterfaceMap): GatewayTarget | undefined {
    const name = this.interfaceNameOf(candidate, interfaces);
    if (this.interfaceName !== undefined && name !== this.interfaceName) {
      return undefined;
    }
    const gatewayAddress =
      this.family === 6 && name !== undefined && isLinkLocal(candidate.gatewayAddress)
        ? `${candidate.gatewayAddress}%${name}`
        : candidate.gatewayAddress;
    const interfaceAddress =
      candidate.interfaceAddress ??
      (name === undefined
        ? undefined
        : pickInterfaceAddress(interfaces[name] ?? [], this.family, candidate.gatewayAddress));
    return interfaceAddress === undefined ? undefined : { interfaceAddress, gatewayAddress };
  }

  private interfaceNameOf(candidate: RouteCandidate, interfaces: InterfaceMap): string | undefined {
    if (candidate.interfaceName !== undefined) {
      return candidate.interfaceName;
    }
    for (const [name, addresses] of Object.entries(interfaces)) {
      for (const entry of addresses ?? []) {
        if (
          (candidate.interfaceAddress !== undefined &&
            entry.address === candidate.interfaceAddress) ||
          (candidate.interfaceIndex !== undefined &&
            entry.family === 'IPv6' &&
            entry.scopeid === candidate.interfaceIndex)
        ) {
          return name;
        }
      }
    }
    return undefined;
  }
}
