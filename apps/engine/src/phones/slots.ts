/** A few things at once, first come, first served. */
export class Slots {
  readonly #waiting = new Set<() => void>();

  constructor(private free: number) {}

  /** Resolves when it is this one's turn, or fails once `signal` ends. Give the slot back afterwards. */
  async take(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    if (this.free > 0) {
      this.free -= 1;
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const start = () => {
        signal.removeEventListener('abort', leave);
        resolve();
      };
      const leave = () => {
        this.#waiting.delete(start);
        reject(signal.reason);
      };
      this.#waiting.add(start);
      signal.addEventListener('abort', leave);
    });
  }

  give(): void {
    const [next] = this.#waiting;
    if (!next) {
      this.free += 1;
      return;
    }
    this.#waiting.delete(next);
    next();
  }
}
