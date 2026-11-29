import type { EpochObservation } from '../nat-pmp/gateway-reset.js';

/**
 * Decides whether a PCP server has lost its state, by the rules in RFC 6887 section 8.5.
 *
 * The epoch is treated as invalid when it went backwards by more than one second, or when
 * the server clock ran more than one sixteenth fast or slow against the local clock (with two
 * seconds of slack). This is not the NAT-PMP rule, which allows one eighth and has no
 * fast-clock condition. The first reply from a server is always valid, so the caller only
 * calls this when it has a previous observation.
 */
export function detectPcpServerReset(
  previous: EpochObservation,
  current: EpochObservation,
): boolean {
  const clientDelta = Math.max(
    0,
    Math.floor((current.observedAtMs - previous.observedAtMs) / 1000),
  );
  const serverDelta = current.epochSeconds - previous.epochSeconds;

  if (serverDelta < -1) {
    return true;
  }
  if (clientDelta + 2 < serverDelta - Math.floor(serverDelta / 16)) {
    return true;
  }
  return serverDelta + 2 < clientDelta - Math.floor(clientDelta / 16);
}
