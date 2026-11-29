import type { Clock } from '../../src/time/clock.js';

/** A clock that only moves when a test advances it. */
export class FakeClock implements Clock {
  private current: number;

  constructor(startMs = 0) {
    this.current = startMs;
  }

  nowMs(): number {
    return this.current;
  }

  advanceMs(ms: number): void {
    if (ms < 0) {
      throw new RangeError('a clock cannot move backwards');
    }
    this.current += ms;
  }
}
