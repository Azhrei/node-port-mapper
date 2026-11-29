import { PortMappingError, PortMappingErrorCode } from '../errors/port-mapping-error.js';
import type { ProtocolClient } from '../protocols/protocol-client.js';
import type { GatewayTarget } from '../types/gateway.js';
import type { NatProtocol } from '../types/mapping.js';

export interface Selection {
  /** The highest priority client whose probe answered. */
  readonly selected: ProtocolClient;
  /** Protocols known to have answered when the choice was made, in priority order. */
  readonly answered: readonly NatProtocol[];
  /**
   * The clients behind `selected` that answered, in priority order. It waits for probes that
   * are still running, and a probe that fails counts as no answer.
   */
  fallbacks(): Promise<readonly ProtocolClient[]>;
  /** Aborts probes that are still running. */
  cancel(): void;
}

type Outcome =
  | { readonly ok: true; readonly answered: boolean }
  | { readonly ok: false; readonly error: unknown };

function answers(outcome: Outcome | undefined): boolean {
  return outcome?.ok === true && outcome.answered;
}

/**
 * Probes every client at once and picks the first in the given order that answers. The wait
 * ends as soon as the winner is known, so a fast answer from a high priority protocol does
 * not wait for slow ones behind it. A probe that rejects fails the selection, because
 * rejection means abort or a local failure, not a silent gateway.
 *
 * Rejects with `UNSUPPORTED_PROTOCOL` when no client answers.
 */
export async function selectProtocol(
  clients: readonly ProtocolClient[],
  target: GatewayTarget,
  signal: AbortSignal | undefined,
): Promise<Selection> {
  const internal = new AbortController();
  const forward = (): void => {
    internal.abort(signal?.reason);
  };
  if (signal?.aborted === true) {
    forward();
  }
  signal?.addEventListener('abort', forward, { once: true });

  const probes = clients.map((client) =>
    client.probe(target, { signal: internal.signal }).then(
      (answered): Outcome => ({ ok: true, answered }),
      (error: unknown): Outcome => ({ ok: false, error }),
    ),
  );
  const known: (Outcome | undefined)[] = clients.map(() => undefined);
  probes.forEach((probe, index) => {
    void probe.then((outcome) => {
      known[index] = outcome;
    });
  });

  try {
    for (let index = 0; index < clients.length; index += 1) {
      const outcome = await probes[index];
      if (outcome?.ok === false) {
        internal.abort(outcome.error);
        throw outcome.error instanceof Error ? outcome.error : new Error(String(outcome.error));
      }
      if (outcome?.answered !== true) {
        continue;
      }
      const selected = clients[index];
      if (selected === undefined) {
        break;
      }
      signal?.removeEventListener('abort', forward);
      const answered = clients
        .filter((_, position) => position === index || answers(known[position]))
        .map((client) => client.natProtocol);
      return {
        selected,
        answered,
        async fallbacks() {
          const later: ProtocolClient[] = [];
          for (let next = index + 1; next < clients.length; next += 1) {
            const result = await probes[next];
            const client = clients[next];
            if (client !== undefined && result?.ok === true && result.answered) {
              later.push(client);
            }
          }
          return later;
        },
        cancel() {
          internal.abort();
        },
      };
    }
  } catch (error) {
    signal?.removeEventListener('abort', forward);
    throw error;
  }
  signal?.removeEventListener('abort', forward);
  throw new PortMappingError(
    PortMappingErrorCode.UNSUPPORTED_PROTOCOL,
    'no gateway protocol answered (tried ' +
      clients.map((client) => client.natProtocol).join(', ') +
      ')',
  );
}
