import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * The safe point for restarting the engine: every journaled step and effect passes through here.
 * Closed, the gate holds new steps back, and once none is running the engine can stop without
 * losing work: each task resumes from its journal at the step it was about to take.
 */
export class StepGate {
  #running = 0;
  #closed: { opened: Promise<void>; open: () => void } | undefined;
  readonly #idle = new Set<() => void>();
  /** Set inside a step, so an effect a step performs never waits on its own step. */
  readonly #inside = new AsyncLocalStorage<true>();

  /** Steps running now. */
  get running(): number {
    return this.#running;
  }

  /** Run `fn` as one step, waiting first while the gate is closed. */
  async pass<T>(signal: AbortSignal, fn: () => Promise<T>): Promise<T> {
    if (this.#inside.getStore()) return fn();
    while (this.#closed) {
      signal.throwIfAborted();
      await abortable(this.#closed.opened, signal);
    }
    this.#running++;
    try {
      return await this.#inside.run(true, fn);
    } finally {
      this.#running--;
      if (this.#running === 0) for (const resolve of this.#idle) resolve();
    }
  }

  /** Hold new steps back until `open`. */
  close(): void {
    if (this.#closed) return;
    let open = () => {};
    const opened = new Promise<void>((resolve) => {
      open = resolve;
    });
    this.#closed = { opened, open };
  }

  open(): void {
    this.#closed?.open();
    this.#closed = undefined;
  }

  /** Resolves true once no step is running, or false after `timeoutMs`. */
  drained(timeoutMs: number): Promise<boolean> {
    if (this.#running === 0) return Promise.resolve(true);
    return new Promise((resolve) => {
      const done = (drained: boolean) => {
        clearTimeout(timer);
        this.#idle.delete(onIdle);
        resolve(drained);
      };
      const onIdle = () => done(true);
      const timer = setTimeout(() => done(false), timeoutMs);
      this.#idle.add(onIdle);
    });
  }
}

function abortable(promise: Promise<void>, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    });
  });
}
