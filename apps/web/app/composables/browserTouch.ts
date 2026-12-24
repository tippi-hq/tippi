import type { LiveInput } from '@tippi/protocol';

/** A finger, in pixels from the corner of the box that shows the page. */
export interface Finger {
  id: number;
  x: number;
  y: number;
}
interface Size {
  width: number;
  height: number;
}
/** Where the picture of the page is in its box. At a scale of 1 it is as wide as the box. */
export interface Look {
  scale: number;
  x: number;
  y: number;
}

const HOLD_MS = 450;
/** A finger never keeps quite still. */
const STILL_PX = 8;
const DOUBLE_TAP_MS = 300;
const DOUBLE_TAP_PX = 24;
const MAX_SCALE = 5;

const clamp = (value: number, least: number, most: number) =>
  Math.min(Math.max(value, least), most);

/** The nearest look without empty space beside the picture, as far as it can fill the box. */
export function fit(look: Look, box: Size, page: Size): Look {
  const scale = clamp(look.scale, 1, MAX_SCALE);
  const height = ((box.width * page.height) / page.width) * scale;
  return {
    scale,
    x: clamp(look.x, box.width * (1 - scale), 0),
    y: clamp(look.y, Math.min(0, box.height - height), 0),
  };
}

/**
 * Turns fingers on a picture of a page into what a mouse would do there (TP-334). A tap clicks. A
 * drag moves the picture, and scrolls the page with what is left of it. Holding still presses the
 * button until the finger lifts, for sliders and "press and hold". Two fingers zoom.
 */
export function browserTouch(options: {
  box(): Size;
  page(): Size;
  look: { value: Look };
  send(input: LiveInput): void;
}) {
  const { look } = options;
  const fingers = new Map<number, Finger>();
  let doing: 'nothing' | 'deciding' | 'moving' | 'holding' | 'zooming' = 'nothing';
  let start: Finger = { id: 0, x: 0, y: 0 };
  let last = start;
  let holdTimer: ReturnType<typeof setTimeout> | undefined;
  let lastTap = { at: Number.NEGATIVE_INFINITY, x: 0, y: 0 };

  /** Page pixels for each pixel of the box. */
  const perPixel = () => options.page().width / options.box().width / look.value.scale;
  const onPage = ({ x, y }: Finger) => ({
    x: (x - look.value.x) * perPixel(),
    y: (y - look.value.y) * perPixel(),
  });

  type Mouse = Extract<LiveInput, { type: 'mouse' }>;
  function mouse(event: Mouse['event'], at: Finger, rest: Partial<Mouse> = {}) {
    const page = options.page();
    const { x, y } = onPage(at);
    options.send({
      type: 'mouse',
      event,
      x: clamp(x, 0, page.width - 1),
      y: clamp(y, 0, page.height - 1),
      button: event === 'down' || event === 'up' ? 'left' : 'none',
      buttons: 0,
      clickCount: 0,
      deltaX: 0,
      deltaY: 0,
      modifiers: 0,
      ...rest,
    });
  }

  function press(at: Finger, clickCount: number) {
    mouse('move', at);
    mouse('down', at, { buttons: 1, clickCount });
  }

  /** Lets go of whatever one finger was doing. */
  function letGo() {
    clearTimeout(holdTimer);
    if (doing === 'holding') mouse('up', last, { clickCount: 1 });
  }

  function tap(at: Finger, now: number) {
    const isDouble =
      now - lastTap.at < DOUBLE_TAP_MS &&
      Math.hypot(at.x - lastTap.x, at.y - lastTap.y) < DOUBLE_TAP_PX;
    lastTap = { at: isDouble ? Number.NEGATIVE_INFINITY : now, x: at.x, y: at.y };
    press(at, isDouble ? 2 : 1);
    mouse('up', at, { clickCount: isDouble ? 2 : 1 });
  }

  function drag(to: Finger) {
    const wanted = {
      ...look.value,
      x: look.value.x + to.x - last.x,
      y: look.value.y + to.y - last.y,
    };
    look.value = fit(wanted, options.box(), options.page());
    const deltaX = (look.value.x - wanted.x) * perPixel();
    const deltaY = (look.value.y - wanted.y) * perPixel();
    if (deltaX || deltaY) mouse('wheel', to, { deltaX, deltaY });
  }

  /** The middle of two fingers, and how far they are apart. */
  function pinch() {
    const [a, b] = [...fingers.values()];
    if (!a || !b) return undefined;
    return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, apart: Math.hypot(a.x - b.x, a.y - b.y) };
  }

  function zoom(finger: Finger) {
    const before = pinch();
    fingers.set(finger.id, finger);
    const after = pinch();
    if (!before || !after || before.apart === 0) return;
    const scale = clamp((look.value.scale * after.apart) / before.apart, 1, MAX_SCALE);
    const by = scale / look.value.scale;
    // What was between the fingers stays there.
    const x = after.x - (before.x - look.value.x) * by;
    const y = after.y - (before.y - look.value.y) * by;
    look.value = fit({ scale, x, y }, options.box(), options.page());
  }

  return {
    down(finger: Finger) {
      if (fingers.size >= 2) return;
      fingers.set(finger.id, finger);
      if (fingers.size === 2) {
        letGo();
        doing = 'zooming';
        return;
      }
      const { y } = onPage(finger);
      start = last = finger;
      // Below the picture there is nothing to touch.
      if (y >= options.page().height) return;
      doing = 'deciding';
      holdTimer = setTimeout(() => {
        doing = 'holding';
        press(last, 1);
      }, HOLD_MS);
    },
    move(finger: Finger) {
      if (!fingers.has(finger.id)) return;
      if (doing === 'zooming') return zoom(finger);
      fingers.set(finger.id, finger);
      if (doing === 'deciding' && Math.hypot(finger.x - start.x, finger.y - start.y) > STILL_PX) {
        clearTimeout(holdTimer);
        doing = 'moving';
      }
      if (doing === 'moving') drag(finger);
      if (doing === 'holding') mouse('move', finger, { button: 'left', buttons: 1 });
      if (doing !== 'deciding') last = finger;
    },
    /** `isTouch` is false when the system took the finger, such as for a call. */
    up(id: number, now: number, isTouch = true) {
      if (!fingers.delete(id)) return;
      letGo();
      if (doing === 'deciding' && isTouch) tap(start, now);
      // The finger that is left after zooming does nothing.
      doing = 'nothing';
    },
  };
}

/** Typing a text, key by key as far as a keyboard has them: a box for one digit takes no more. */
export function typing(text: string): LiveInput[] {
  return [...text].flatMap((char) =>
    /^[ -~]$/.test(char) ? pressing(char, codeOf(char), char) : { type: 'text', text: char },
  );
}

/** Pressing one key, and letting it go. */
export function pressing(key: string, code = key, text = ''): LiveInput[] {
  const both = { type: 'key', key, code, modifiers: 0 } as const;
  return [
    { ...both, event: 'down', text },
    { ...both, event: 'up', text: '' },
  ];
}

function codeOf(char: string): string {
  if (/[a-z]/i.test(char)) return `Key${char.toUpperCase()}`;
  if (/\d/.test(char)) return `Digit${char}`;
  return char === ' ' ? 'Space' : '';
}
