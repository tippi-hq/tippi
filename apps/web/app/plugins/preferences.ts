/** How long the window waits for Settings' choices before it opens with the defaults. */
const WAIT_MS = 1000;

/**
 * Settings' choices, read before the first paint, so the window opens at the text size picked.
 * A slow engine never leaves it blank: it opens with the defaults and takes them when they come.
 */
export default defineNuxtPlugin(async () => {
  const toast = useToast();
  const loading = usePreferences()
    .load()
    .catch((error: unknown) => {
      toast.add({
        title: 'Your settings didn’t load',
        description: errorMessage(error),
        color: 'error',
      });
    });
  await Promise.race([loading, new Promise((resolve) => setTimeout(resolve, WAIT_MS))]);
});
