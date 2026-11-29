/** Source of the current time, injected so expiry and renewal logic can be tested. */
export interface Clock {
  /** Current time as epoch milliseconds. */
  nowMs(): number;
}

export const systemClock: Clock = {
  nowMs: () => Date.now(),
};
