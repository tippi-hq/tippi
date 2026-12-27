type WindowRequest =
  { action: 'insets' | 'move' | 'maximize' } | { action: 'theme'; dark: boolean };

/** The page's top row, which stands in for a title bar. */
const ROW_HEIGHT = 40;
/** Further than this with the button down is a drag, not a click. */
const DRAG_DISTANCE = 4;
/** What has its own use for a click or a drag. */
const IN_USE =
  'a, button, input, textarea, [role=tab], [role=button], [role=dialog], [draggable=true]';

/**
 * In an app without a title bar, the page's top row takes its place: it leaves room for the window
 * buttons drawn over it, and moves the window. The Mac app does this by itself: its `window` handler
 * is another one, which takes any message for a drag and never answers.
 */
export function useWindowFrame(zoom: () => number): void {
  if (document.documentElement.dataset.shell === 'mac') return;
  const shell = shellHandler<WindowRequest>('window');
  if (!shell) return;
  const colorMode = useColorMode();
  watchEffect(() => shell.postMessage({ action: 'theme', dark: colorMode.value === 'dark' }));
  watch(
    zoom,
    async () => {
      const { start, end } = (await shell.postMessage({ action: 'insets' })) as {
        start: number;
        end: number;
      };
      const { style } = document.documentElement;
      style.setProperty('--window-row', `${ROW_HEIGHT}px`);
      style.setProperty('--window-start', `${start}px`);
      style.setProperty('--window-end', `${end}px`);
    },
    { immediate: true },
  );

  const onRow = (event: MouseEvent) =>
    event.button === 0 &&
    event.clientY < ROW_HEIGHT &&
    event.target instanceof Element &&
    !event.target.closest(IN_USE);

  document.addEventListener('mousedown', (down) => {
    if (!onRow(down)) return;
    // Otherwise the drag selects the page's text on its way.
    down.preventDefault();
    const each = new AbortController();
    const stop = () => each.abort();
    const move = (event: MouseEvent) => {
      if (Math.hypot(event.clientX - down.clientX, event.clientY - down.clientY) < DRAG_DISTANCE)
        return;
      stop();
      shell.postMessage({ action: 'move' });
    };
    document.addEventListener('mousemove', move, { signal: each.signal });
    document.addEventListener('mouseup', stop, { signal: each.signal });
  });
  document.addEventListener('dblclick', (event) => {
    if (onRow(event)) shell.postMessage({ action: 'maximize' });
  });
}
