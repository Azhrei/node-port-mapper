/** Source of one-shot timers, injected so retry logic can be tested without real time. */
export interface Scheduler {
  /** Runs the callback once after `delayMs`. Returns a function that cancels it. */
  setTimeout(callback: () => void, delayMs: number): () => void;
}

export const systemScheduler: Scheduler = {
  setTimeout: (callback, delayMs) => {
    const handle = setTimeout(callback, delayMs);
    return () => {
      clearTimeout(handle);
    };
  },
};
