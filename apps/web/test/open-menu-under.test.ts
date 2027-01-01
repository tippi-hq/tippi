import { afterEach, expect, it, vi } from 'vitest';
import { openMenuUnder } from '../app/composables/openMenuUnder.js';

/** The parts of a mouse event a menu reads; Node has none of its own. */
class FakeMouseEvent extends Event {
  readonly clientX: number;
  readonly clientY: number;
  constructor(type: string, init: MouseEventInit) {
    super(type, init);
    this.clientX = init.clientX ?? 0;
    this.clientY = init.clientY ?? 0;
  }
}

afterEach(() => vi.unstubAllGlobals());

it('opens a menu under the button, even where the app cancels right-clicks (#13)', () => {
  vi.stubGlobal('MouseEvent', FakeMouseEvent);
  const button = Object.assign(new EventTarget(), {
    getBoundingClientRect: () => ({ left: 20, bottom: 40 }),
  });
  let seen: Event | undefined;
  button.addEventListener('contextmenu', (event) => {
    // What the Mac app's page script does to every right-click.
    event.preventDefault();
    seen = event;
  });
  openMenuUnder(button as unknown as HTMLElement);
  expect(seen).toMatchObject({ clientX: 20, clientY: 44, defaultPrevented: false });
});
