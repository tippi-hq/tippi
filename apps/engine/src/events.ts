import { EventEmitter } from 'node:events';
import type { Task } from '@dotkin/protocol';

/** Live updates for connected apps. Emitted after commit; never a source of truth. */
export type EngineEvent = { type: 'task'; task: Task } | { type: 'journal'; taskId: string };

export class EngineEvents {
  readonly #emitter = new EventEmitter();

  constructor() {
    this.#emitter.setMaxListeners(0);
  }

  emit(event: EngineEvent): void {
    this.#emitter.emit('event', event);
  }

  /** Returns an unsubscribe function. */
  subscribe(listener: (event: EngineEvent) => void): () => void {
    this.#emitter.on('event', listener);
    return () => this.#emitter.off('event', listener);
  }
}
