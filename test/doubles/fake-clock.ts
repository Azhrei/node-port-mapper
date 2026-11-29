import type { Clock } from '../../src/time/clock.js';
import type { Scheduler } from '../../src/time/scheduler.js';

interface PendingTimer {
  readonly id: number;
  readonly dueMs: number;
  readonly callback: () => void;
}

/** Lets already-resolved promises run their continuations. */
function flushPromises(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

/** A clock and scheduler that only move when a test advances them. */
export class FakeClock implements Clock, Scheduler {
  private current: number;
  private nextId = 0;
  private timers: PendingTimer[] = [];

  constructor(startMs = 0) {
    this.current = startMs;
  }

  nowMs(): number {
    return this.current;
  }

  get pendingTimerCount(): number {
    return this.timers.length;
  }

  setTimeout(callback: () => void, delayMs: number): () => void {
    const timer: PendingTimer = { id: this.nextId++, dueMs: this.current + delayMs, callback };
    this.timers.push(timer);
    return () => {
      this.timers = this.timers.filter((candidate) => candidate.id !== timer.id);
    };
  }

  /** Moves time forward and runs every timer that comes due, in order. */
  advanceMs(ms: number): void {
    const target = this.targetAfter(ms);
    for (let timer = this.nextDue(target); timer !== undefined; timer = this.nextDue(target)) {
      this.fire(timer);
    }
    this.current = target;
  }

  /** Like `advanceMs`, but lets promise continuations run after each timer so async code can react. */
  async advanceMsAsync(ms: number): Promise<void> {
    const target = this.targetAfter(ms);
    await flushPromises();
    for (let timer = this.nextDue(target); timer !== undefined; timer = this.nextDue(target)) {
      this.fire(timer);
      await flushPromises();
    }
    this.current = target;
    await flushPromises();
  }

  private targetAfter(ms: number): number {
    if (ms < 0) {
      throw new RangeError('a clock cannot move backwards');
    }
    return this.current + ms;
  }

  private nextDue(target: number): PendingTimer | undefined {
    let next: PendingTimer | undefined;
    for (const timer of this.timers) {
      if (
        timer.dueMs <= target &&
        (next === undefined ||
          timer.dueMs < next.dueMs ||
          (timer.dueMs === next.dueMs && timer.id < next.id))
      ) {
        next = timer;
      }
    }
    return next;
  }

  private fire(timer: PendingTimer): void {
    this.timers = this.timers.filter((candidate) => candidate.id !== timer.id);
    this.current = Math.max(this.current, timer.dueMs);
    timer.callback();
  }
}
