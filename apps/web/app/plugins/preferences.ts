/** A window that never opens is worse than one with the defaults. */
const WAIT_MS = 10_000;

interface ThemeHandler {
  postMessage(theme: string): void;
}

/**
 * Settings' choices and where the user left off, read before the app shows, so it opens at the text
 * size picked with its tabs and drafts. It waits for a slow engine: opened without them, it would
 * save an empty box over a draft, or start a chat in the wrong project.
 */
export default defineNuxtPlugin(async () => {
  const toast = useToast();
  const colorMode = useColorMode();
  const { load, theme } = usePreferences();

  // The page came with the theme the engine keeps, so nothing is shown in the default one while
  // that is read. The Mac app keeps it too, for before the page is there (ThemeBridge).
  const showTheme = () => {
    colorMode.preference = theme.value;
    const page = window as { webkit?: { messageHandlers?: { theme?: ThemeHandler } } };
    page.webkit?.messageHandlers?.theme?.postMessage(theme.value);
  };
  watch(theme, showTheme);

  const loading = load()
    .then(showTheme)
    .catch((error: unknown) => {
      toast.add({
        title: 'Your settings didn’t load',
        description: errorMessage(error),
        color: 'error',
      });
    });
  await Promise.race([loading, new Promise((resolve) => setTimeout(resolve, WAIT_MS))]);
});
