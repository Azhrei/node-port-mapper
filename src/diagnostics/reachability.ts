import { createServer, type Server } from 'node:net';
import { PortMappingError, PortMappingErrorCode } from '../errors/port-mapping-error.js';
import type { NetworkTransport } from '../network/transport.js';
import type { Clock } from '../time/clock.js';
import type { Scheduler } from '../time/scheduler.js';
import type { GatewayTarget } from '../types/gateway.js';
import type { ReachabilityResult } from './report.js';

export interface ReachabilityRequest {
  readonly target: GatewayTarget;
  /** The port the gateway forwards, the one the outside connects to. */
  readonly externalPort: number;
  /** The local port the mapping forwards to. A temporary listener opens here. */
  readonly internalPort: number;
  readonly protocol: 'TCP' | 'UDP';
  readonly signal?: AbortSignal;
}

/** Asks an outside service whether a mapped port can be reached from the internet. */
export interface ReachabilityChecker {
  check(request: ReachabilityRequest): Promise<ReachabilityResult>;
}

export interface TcpListener {
  close(): Promise<void>;
}

/**
 * Opens something that accepts connections, because a check needs an answer on the port.
 * Rejects with `PORT_IN_USE` when another program holds the port. Injected on its own so the
 * network transport and its fakes stay unchanged.
 */
export interface TcpListenerFactory {
  listen(options: { readonly address: string; readonly port: number }): Promise<TcpListener>;
}

/** `TcpListenerFactory` over `node:net`. Every connection is accepted and closed at once. */
export const nodeTcpListenerFactory: TcpListenerFactory = {
  listen({ address, port }) {
    return new Promise((resolve, reject) => {
      const server: Server = createServer((socket) => {
        socket.on('error', () => undefined);
        socket.end();
      });
      server.once('error', (error: NodeJS.ErrnoException) => {
        reject(
          error.code === 'EADDRINUSE'
            ? new PortMappingError(
                PortMappingErrorCode.PORT_IN_USE,
                `port ${String(port)} is already in use on ${address}`,
                { cause: error },
              )
            : new PortMappingError(
                PortMappingErrorCode.NETWORK_ERROR,
                `cannot listen on ${address}:${String(port)}`,
                { cause: error },
              ),
        );
      });
      server.listen({ host: address, port }, () => {
        resolve({
          close: () =>
            new Promise<void>((done) => {
              server.close(() => {
                done();
              });
            }),
        });
      });
    });
  },
};

export interface EchoIpReachabilityOptions {
  readonly transport: NetworkTransport;
  readonly listeners: TcpListenerFactory;
  readonly clock: Clock;
  readonly scheduler: Scheduler;
  /** Name of the service, recorded in the result. */
  readonly service: string;
  /** The address of the port endpoint. The external port is appended. */
  readonly url: string;
  /** The least time between two requests. */
  readonly minIntervalSeconds: number;
  /** How many times a 429 answer is waited out. Defaults to 2. */
  readonly maxRateLimitRetries?: number;
}

function invalid(message: string): PortMappingError {
  return new PortMappingError(PortMappingErrorCode.INVALID_RESPONSE, message);
}

function aborted(signal: AbortSignal): PortMappingError {
  return new PortMappingError(PortMappingErrorCode.ABORTED, 'the check was aborted', {
    cause: signal.reason,
  });
}

/**
 * The `echoip-port` service kind, which `ifconfig.co` and any self-hosted `echoip` speak:
 * `GET <url><port>` tests the port on the address the request comes from. The request is
 * bound to the interface of the target so it leaves through the gateway being tested.
 * See `design/diagnostics.md`.
 */
export class EchoIpReachabilityChecker implements ReachabilityChecker {
  private readonly retries: number;
  private lastRequestMs: number | undefined;

  constructor(private readonly options: EchoIpReachabilityOptions) {
    if (!Number.isFinite(options.minIntervalSeconds) || options.minIntervalSeconds < 0) {
      throw new PortMappingError(
        PortMappingErrorCode.INVALID_ARGUMENT,
        'minIntervalSeconds must not be negative',
      );
    }
    this.retries = options.maxRateLimitRetries ?? 2;
  }

  async check(request: ReachabilityRequest): Promise<ReachabilityResult> {
    const { service, clock } = this.options;
    const base = {
      service,
      protocol: request.protocol,
      externalPort: request.externalPort,
    } as const;
    if (request.protocol === 'UDP') {
      return {
        ...base,
        checkedAtMs: clock.nowMs(),
        outcome: 'not-checked',
        detail: 'the service tests TCP only',
      };
    }
    const listener = await this.options.listeners.listen({
      address: request.target.interfaceAddress,
      port: request.internalPort,
    });
    try {
      const answer = await this.ask(request);
      return {
        ...base,
        checkedAtMs: clock.nowMs(),
        outcome: answer.reachable ? 'reachable' : 'unreachable',
        ...(answer.ip === undefined ? {} : { seenAddress: answer.ip }),
        ...(answer.status === undefined ? {} : { detail: answer.status }),
      };
    } finally {
      await listener.close();
    }
  }

  private async ask(
    request: ReachabilityRequest,
  ): Promise<{ reachable: boolean; ip?: string; status?: string }> {
    const { transport, url } = this.options;
    for (let attempt = 0; ; attempt += 1) {
      await this.waitForTurn(request.signal);
      this.lastRequestMs = this.options.clock.nowMs();
      const response = await transport.httpRequest({
        method: 'GET',
        url: `${url}${String(request.externalPort)}`,
        headers: { accept: 'application/json' },
        localAddress: request.target.interfaceAddress,
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      });
      if (response.status === 429 && attempt < this.retries) {
        const header = Number(response.headers['retry-after']);
        const seconds = Number.isFinite(header) && header > 0 ? header : undefined;
        if (seconds !== undefined) {
          this.lastRequestMs = this.options.clock.nowMs() + seconds * 1000 - this.interval();
        }
        continue;
      }
      if (response.status !== 200) {
        throw invalid(`the reachability service answered HTTP ${String(response.status)}`);
      }
      return this.parse(response.body);
    }
  }

  private parse(body: string): { reachable: boolean; ip?: string; status?: string } {
    let value: unknown;
    try {
      value = JSON.parse(body);
    } catch {
      throw invalid('the reachability service did not answer with JSON');
    }
    if (typeof value !== 'object' || value === null) {
      throw invalid('the reachability service answer is not an object');
    }
    const fields = value as Record<string, unknown>;
    const reachable = fields['reachable'];
    if (typeof reachable !== 'boolean') {
      throw invalid('the reachability service answer has no "reachable" field');
    }
    const ip = fields['ip'];
    const status = fields['status'];
    return {
      reachable,
      ...(typeof ip === 'string' ? { ip } : {}),
      ...(typeof status === 'string' ? { status } : {}),
    };
  }

  private interval(): number {
    return this.options.minIntervalSeconds * 1000;
  }

  private async waitForTurn(signal: AbortSignal | undefined): Promise<void> {
    if (signal?.aborted === true) {
      throw aborted(signal);
    }
    if (this.lastRequestMs === undefined) {
      return;
    }
    const wait = this.lastRequestMs + this.interval() - this.options.clock.nowMs();
    if (wait <= 0) {
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        cancel();
        reject(signal === undefined ? new Error('aborted') : aborted(signal));
      };
      const cancel = this.options.scheduler.setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, wait);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }
}
