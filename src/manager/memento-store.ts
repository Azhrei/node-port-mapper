import type { MappingMemento } from './memento.js';
import { parseMemento } from './memento.js';

/** The caretaker of the Memento pattern: it keeps a snapshot and never looks inside it. */
export interface MementoStore {
  /** Resolves with the last saved snapshot, or `undefined` if there is none. */
  load(): Promise<MappingMemento | undefined>;
  save(memento: MappingMemento): Promise<void>;
  clear(): Promise<void>;
}

/** Holds one snapshot in memory. A test double, and a default that survives nothing. */
export class InMemoryMementoStore implements MementoStore {
  private stored: string | undefined;

  load(): Promise<MappingMemento | undefined> {
    try {
      return Promise.resolve(
        this.stored === undefined ? undefined : parseMemento(JSON.parse(this.stored)),
      );
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }

  save(memento: MappingMemento): Promise<void> {
    // Serializing makes the stored snapshot independent of later changes by the caller.
    this.stored = JSON.stringify(memento);
    return Promise.resolve();
  }

  clear(): Promise<void> {
    this.stored = undefined;
    return Promise.resolve();
  }
}
