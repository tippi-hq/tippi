/** A phone gives up on an answer after 45 seconds of silence. */
export const KEEP_ALIVE_MS = 30_000;

/** `wait` waits until `wake` is called, and no longer than it says. */
export function pause(): { wait(ms: number): Promise<void>; wake(): void } {
  let wake = () => {};
  return {
    wait: (ms) =>
      new Promise((resolve) => {
        const timer = setTimeout(resolve, ms);
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
      }),
    wake: () => wake(),
  };
}
