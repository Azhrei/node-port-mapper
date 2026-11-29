import type { PortMapping } from '../../types/mapping.js';

/** What a gateway reported about its own uptime, and when this client heard it. */
export interface EpochObservation {
  /** The gateway seconds-since-start-of-epoch counter. */
  readonly epochSeconds: number;
  /** Local `Clock` time in epoch milliseconds when the reply arrived. */
  readonly observedAtMs: number;
}

/** Fraction of local elapsed time a gateway epoch is assumed to advance (RFC 6886 section 3.6). */
const CONSERVATIVE_RATE = 7 / 8;
/** Seconds of slack before a lower epoch counts as a reset (RFC 6886 section 3.6). */
const SLACK_SECONDS = 2;

/** Reads the epoch observation stored on a mapping by `NatPmpClient` or `PcpClient`, if there is one. */
export function epochObservationOf(mapping: PortMapping): EpochObservation | undefined {
  if (mapping.natProtocol !== 'nat-pmp' && mapping.natProtocol !== 'pcp') {
    return undefined;
  }
  const raw = mapping.protocolData?.['gatewayEpochSeconds'];
  if (raw === undefined) {
    return undefined;
  }
  const epochSeconds = Number(raw);
  if (!Number.isInteger(epochSeconds) || epochSeconds < 0) {
    return undefined;
  }
  return { epochSeconds, observedAtMs: mapping.createdAtMs };
}

/**
 * Decides whether a gateway has lost its mappings, by the rule in RFC 6886 section 3.6.
 *
 * The client estimates the gateway epoch as the previous value plus 7/8 of the local time
 * elapsed since then. If the new value is lower than that estimate by more than 2 seconds,
 * the gateway restarted. The RFC then requires every active mapping to be renewed at once.
 */
export function detectGatewayReset(previous: EpochObservation, current: EpochObservation): boolean {
  const elapsedSeconds = Math.max(0, (current.observedAtMs - previous.observedAtMs) / 1000);
  const estimate = previous.epochSeconds + elapsedSeconds * CONSERVATIVE_RATE;
  return current.epochSeconds < estimate - SLACK_SECONDS;
}
