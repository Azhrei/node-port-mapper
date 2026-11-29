/**
 * Runs tasks one at a time, in the order they were added. A task that throws does not stop
 * the tasks behind it. Internal to the manager: it keeps memento saves from interleaving.
 */
export class AsyncQueue {
  private tail: Promise<unknown> = Promise.resolve();

  /** Adds a task. The result settles the same way the task does. */
  run<T>(task: () => Promise<T> | T): Promise<T> {
    const result = this.tail.then(task);
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  /** Resolves once every task added so far has finished. */
  idle(): Promise<void> {
    return this.tail.then(() => undefined);
  }
}
