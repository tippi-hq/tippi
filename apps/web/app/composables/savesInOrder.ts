/**
 * Saves one at a time, each sending the value as it is when its turn comes, so a slow save never
 * overwrites a later one. A failed save goes to `failed`, which should re-read the saved value.
 */
export function savesInOrder<T>(options: {
  latest: () => T | undefined;
  send: (value: T) => Promise<void>;
  failed: (error: unknown) => Promise<void>;
}): () => Promise<void> {
  let saving = Promise.resolve();
  return () => {
    saving = saving.then(async () => {
      const value = options.latest();
      if (value === undefined) return;
      try {
        await options.send(value);
      } catch (error) {
        await options.failed(error);
      }
    });
    return saving;
  };
}
