/**
 * Opens the context menu around a ⋯ button, under that button: it opens where its event points.
 * The Mac app cancels every right-click to keep its own menu away. This one can't be cancelled,
 * as a cancelled one opens nothing.
 */
export function openMenuUnder(button: HTMLElement) {
  const { left, bottom } = button.getBoundingClientRect();
  button.dispatchEvent(
    new MouseEvent('contextmenu', { bubbles: true, clientX: left, clientY: bottom + 4 }),
  );
}
