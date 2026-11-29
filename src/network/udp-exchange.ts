import { PortMappingError, PortMappingErrorCode } from '../errors/port-mapping-error.js';
import { randomFraction, type RandomSource } from '../random/random-source.js';
import type { Scheduler } from '../time/scheduler.js';
import type { UdpMessage, UdpSocket } from './transport.js';

export interface RetryPolicy {
  /** Wait after the first send, in milliseconds. It doubles after every attempt. */
  readonly initialDelayMs: number;
  /** Total number of sends, including the first. */
  readonly maxAttempts: number;
  /** Upper limit for a single wait in milliseconds. No limit when omitted. */
  readonly maxDelayMs?: number;
  /**
   * Each wait is multiplied by a random factor from `1 - jitter` to `1 + jitter`.
   * Needs `random` in the exchange parameters. A fraction from 0 up to but not including 1.
   */
  readonly jitter?: number;
}

export interface UdpExchangeParams<T> {
  readonly socket: UdpSocket;
  readonly request: Uint8Array;
  readonly port: number;
  readonly address: string;
  readonly retry: RetryPolicy;
  readonly scheduler: Scheduler;
  readonly signal?: AbortSignal;
  /** Used only for `retry.jitter`. */
  readonly random?: RandomSource;
  /**
   * Called for each inbound datagram. Return a value if the datagram answers the request,
   * or `undefined` to ignore it. May throw to fail the exchange.
   */
  readonly accept: (message: UdpMessage) => T | undefined;
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

/**
 * Sends a request and waits for an accepted reply, resending on a doubling schedule.
 *
 * Waits double up to `maxDelayMs` and are jittered when `retry.jitter` is set.
 * Rejects with `NETWORK_TIMEOUT` after the last wait, `NETWORK_ERROR` if a send fails,
 * `ABORTED` if the signal fires, `INVALID_ARGUMENT` for a bad retry policy, or whatever
 * `accept` throws. The listener and the timer are always released before it settles.
 */
export function udpExchange<T>(params: UdpExchangeParams<T>): Promise<T> {
  const { socket, request, port, address, retry, scheduler, signal, random, accept } = params;

  if (
    !Number.isInteger(retry.maxAttempts) ||
    retry.maxAttempts < 1 ||
    !Number.isFinite(retry.initialDelayMs) ||
    retry.initialDelayMs <= 0 ||
    (retry.maxDelayMs !== undefined && !(retry.maxDelayMs >= retry.initialDelayMs)) ||
    (retry.jitter !== undefined && !(retry.jitter >= 0 && retry.jitter < 1))
  ) {
    return Promise.reject(
      new PortMappingError(
        PortMappingErrorCode.INVALID_ARGUMENT,
        'retry needs a positive initialDelayMs, an integer maxAttempts of at least 1, a maxDelayMs of at least initialDelayMs, and a jitter from 0 up to 1',
      ),
    );
  }
  if (retry.jitter !== undefined && retry.jitter > 0 && random === undefined) {
    return Promise.reject(
      new PortMappingError(
        PortMappingErrorCode.INVALID_ARGUMENT,
        'retry.jitter needs a random source',
      ),
    );
  }

  const delayFor = (index: number): number => {
    const base = Math.min(retry.initialDelayMs * 2 ** index, retry.maxDelayMs ?? Infinity);
    if (random === undefined || retry.jitter === undefined || retry.jitter === 0) {
      return base;
    }
    return base * (1 + retry.jitter * (2 * randomFraction(random) - 1));
  };

  const aborted = (): PortMappingError =>
    new PortMappingError(PortMappingErrorCode.ABORTED, 'the operation was aborted', {
      cause: signal?.reason,
    });

  if (signal?.aborted === true) {
    return Promise.reject(aborted());
  }

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let cancelTimer: (() => void) | undefined;

    const onAbort = (): void => {
      finish(() => {
        reject(aborted());
      });
    };

    const removeListener = socket.onMessage((message) => {
      if (settled) {
        return;
      }
      let value: T | undefined;
      try {
        value = accept(message);
      } catch (error) {
        finish(() => {
          reject(toError(error));
        });
        return;
      }
      if (value !== undefined) {
        const answer = value;
        finish(() => {
          resolve(answer);
        });
      }
    });

    function finish(settle: () => void): void {
      if (settled) {
        return;
      }
      settled = true;
      cancelTimer?.();
      removeListener();
      signal?.removeEventListener('abort', onAbort);
      settle();
    }

    signal?.addEventListener('abort', onAbort, { once: true });

    const attempt = (index: number): void => {
      cancelTimer = scheduler.setTimeout(() => {
        if (index + 1 >= retry.maxAttempts) {
          finish(() => {
            reject(
              new PortMappingError(
                PortMappingErrorCode.NETWORK_TIMEOUT,
                `no reply from ${address}:${String(port)} after ${String(retry.maxAttempts)} attempts`,
              ),
            );
          });
        } else {
          attempt(index + 1);
        }
      }, delayFor(index));

      socket.send(request, port, address).then(undefined, (error: unknown) => {
        finish(() => {
          reject(
            error instanceof PortMappingError
              ? error
              : new PortMappingError(
                  PortMappingErrorCode.NETWORK_ERROR,
                  `failed to send to ${address}:${String(port)}`,
                  { cause: error },
                ),
          );
        });
      });
    };

    attempt(0);
  });
}
