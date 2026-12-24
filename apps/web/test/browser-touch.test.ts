import type { LiveInput } from '@tippi/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { browserTouch, fit, type Look, pressing, typing } from '../app/composables/browserTouch.js';

// A phone's box twice as narrow as the page, and higher than its picture of 400 by 200.
const box = { width: 400, height: 600 };
const page = { width: 800, height: 400 };

describe('fingers on an agent’s browser', () => {
  let look: { value: Look };
  let sent: LiveInput[];
  let touch: ReturnType<typeof browserTouch>;
  const did = () =>
    sent.map((each) => {
      if (each.type !== 'mouse') return each.type;
      const { event, x, y, clickCount, deltaX, deltaY, buttons } = each;
      if (event === 'wheel') return `wheel ${deltaX} ${deltaY}`;
      return `${event} ${x} ${y}${clickCount ? ` x${clickCount}` : ''}${buttons ? ' held' : ''}`;
    });
  const finger = (x: number, y: number, id = 1) => ({ id, x, y });

  beforeEach(() => {
    vi.useFakeTimers();
    look = { value: { scale: 1, x: 0, y: 0 } };
    sent = [];
    touch = browserTouch({
      box: () => box,
      page: () => page,
      look,
      send: (input) => sent.push(input),
    });
  });
  afterEach(() => vi.useRealTimers());

  it('clicks where the user taps, also when zoomed in', () => {
    touch.down(finger(100, 50));
    touch.move(finger(103, 52));
    touch.up(1, 0);
    expect(did()).toEqual(['move 200 100', 'down 200 100 x1 held', 'up 200 100 x1']);
    sent = [];
    look.value = { scale: 2, x: -100, y: -40 };
    touch.down(finger(100, 60));
    touch.up(1, 5000);
    expect(did()[0]).toBe('move 200 100');
  });

  it('double-clicks two quick taps in one place', () => {
    for (const at of [0, 200, 400, 2000]) {
      touch.down(finger(100, 50));
      touch.up(1, at);
    }
    const clicks = sent.flatMap((each) =>
      each.type === 'mouse' && each.event === 'up' ? [each.clickCount] : [],
    );
    expect(clicks).toEqual([1, 2, 1, 1]);
  });

  it('scrolls the page with a drag, as a finger does', () => {
    touch.down(finger(100, 150));
    touch.move(finger(100, 130));
    touch.move(finger(90, 130));
    touch.up(1, 0);
    expect(did()).toEqual(['wheel 0 40', 'wheel 20 0']);
  });

  it('moves the picture first when it is larger than the box', () => {
    look.value = { scale: 4, x: 0, y: 0 };
    touch.down(finger(200, 300));
    touch.move(finger(200, 150));
    expect([look.value.y, did()]).toEqual([-150, []]);
    // Only 50 are left of the 200 below the box.
    touch.move(finger(200, 50));
    expect([look.value.y, did()]).toEqual([-200, ['wheel 0 25']]);
  });

  it('holds the button while the user holds still, and drags with it', () => {
    touch.down(finger(100, 50));
    vi.advanceTimersByTime(500);
    expect(did()).toEqual(['move 200 100', 'down 200 100 x1 held']);
    touch.move(finger(150, 50));
    touch.up(1, 900);
    expect(did().slice(2)).toEqual(['move 300 100 held', 'up 300 100 x1']);
  });

  it('zooms with two fingers around what is between them, and does nothing else', () => {
    touch.down(finger(150, 100));
    touch.down(finger(250, 100, 2));
    touch.move(finger(100, 100));
    touch.move(finger(300, 100, 2));
    vi.advanceTimersByTime(1000);
    expect(look.value).toEqual({ scale: 2, x: -200, y: 0 });
    touch.up(1, 0);
    touch.move(finger(300, 200, 2));
    touch.up(2, 100);
    expect(sent).toEqual([]);
  });

  it('ignores a third finger', () => {
    for (const id of [1, 2, 3]) touch.down(finger(100 * id, 50, id));
    touch.up(3, 0);
    vi.advanceTimersByTime(1000);
    expect(sent).toEqual([]);
  });

  it('lets go of the button when a second finger or the system comes in', () => {
    touch.down(finger(100, 50));
    vi.advanceTimersByTime(500);
    touch.down(finger(200, 50, 2));
    expect(did().at(-1)).toBe('up 200 100 x1');
    touch.up(1, 0);
    touch.up(2, 0);
    sent = [];
    touch.down(finger(100, 50));
    touch.up(1, 0, false);
    vi.advanceTimersByTime(1000);
    expect(sent).toEqual([]);
  });

  it('leaves the page alone when the user touches beside it', () => {
    // Also right after a drag on it.
    touch.down(finger(100, 150));
    touch.move(finger(100, 130));
    touch.up(1, 0);
    sent = [];
    touch.down(finger(100, 300));
    touch.move(finger(100, 250));
    touch.up(1, 0);
    expect(sent).toEqual([]);
    touch.down(finger(100, 300));
    vi.advanceTimersByTime(1000);
    touch.up(1, 0);
    expect(sent).toEqual([]);
  });

  it('shows no more empty space than it must', () => {
    expect(fit({ scale: 0.5, x: 90, y: 90 }, box, page)).toEqual({ scale: 1, x: 0, y: 0 });
    expect(fit({ scale: 9, x: -9000, y: -9000 }, box, page)).toEqual({
      scale: 5,
      x: -1600,
      y: -400,
    });
  });
});

describe('typing into an agent’s browser', () => {
  it('presses the keys that there are, and puts in the rest as text', () => {
    const typed = typing('aB1 é👍').map((each) =>
      each.type === 'key' ? `${each.event} ${each.key} ${each.code} ${each.text}` : each,
    );
    expect(typed).toEqual([
      'down a KeyA a',
      'up a KeyA ',
      'down B KeyB B',
      'up B KeyB ',
      'down 1 Digit1 1',
      'up 1 Digit1 ',
      'down   Space  ',
      'up   Space ',
      { type: 'text', text: 'é' },
      { type: 'text', text: '👍' },
    ]);
  });

  it('presses keys that type nothing', () => {
    expect(pressing('Backspace')).toMatchObject([
      { event: 'down', key: 'Backspace', code: 'Backspace', text: '' },
      { event: 'up', key: 'Backspace' },
    ]);
  });
});
