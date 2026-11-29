import { describe, expect, it } from 'vitest';
import { AsyncQueue } from '../src/manager/async-queue.js';
import { deferred } from './doubles/deferred.js';

describe('AsyncQueue', () => {
  it('runs tasks one at a time in the order they were added', async () => {
    const queue = new AsyncQueue();
    const log: string[] = [];
    const gate = deferred<undefined>();

    const first = queue.run(async () => {
      log.push('first start');
      await gate.promise;
      log.push('first end');
      return 1;
    });
    const second = queue.run(() => {
      log.push('second');
      return 2;
    });
    await Promise.resolve();

    expect(log).toEqual(['first start']);
    gate.resolve(undefined);
    expect(await Promise.all([first, second])).toEqual([1, 2]);
    expect(log).toEqual(['first start', 'first end', 'second']);
  });

  it('passes a failure to its caller and keeps going', async () => {
    const queue = new AsyncQueue();

    const failing = queue.run(() => {
      throw new Error('boom');
    });
    const after = queue.run(() => 'still runs');

    await expect(failing).rejects.toThrow('boom');
    await expect(after).resolves.toBe('still runs');
  });

  it('reports idle once everything has finished, even after failures', async () => {
    const queue = new AsyncQueue();
    void queue.run(() => Promise.reject(new Error('x'))).catch(() => undefined);
    let done = false;
    void queue.run(() => {
      done = true;
    });

    await queue.idle();

    expect(done).toBe(true);
  });
});
