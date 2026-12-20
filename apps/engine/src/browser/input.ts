import type { LiveInput } from '@tippi/protocol';
import type { CDPSession } from 'patchright-core';

/** Keys that do something only with Windows' key code, which Chrome still reads. */
const KEY_CODES: Record<string, number> = {
  Backspace: 8,
  Tab: 9,
  Enter: 13,
  Shift: 16,
  Control: 17,
  Alt: 18,
  Escape: 27,
  ' ': 32,
  PageUp: 33,
  PageDown: 34,
  End: 35,
  Home: 36,
  ArrowLeft: 37,
  ArrowUp: 38,
  ArrowRight: 39,
  ArrowDown: 40,
  Delete: 46,
  Meta: 91,
};

/**
 * The Mac's editing shortcuts, which Chrome carries out only when an event names the command:
 * the Mac does that translation, and these keys come over CDP.
 */
const MAC_COMMANDS: Record<string, string> = {
  'Meta+KeyA': 'selectAll',
  'Meta+KeyZ': 'undo',
  'Shift+Meta+KeyZ': 'redo',
  'Alt+Backspace': 'deleteWordBackward',
  'Meta+Backspace': 'deleteToBeginningOfLine',
  'Alt+Delete': 'deleteWordForward',
  'Alt+ArrowLeft': 'moveWordLeft',
  'Alt+ArrowRight': 'moveWordRight',
  'Meta+ArrowLeft': 'moveToBeginningOfLine',
  'Meta+ArrowRight': 'moveToEndOfLine',
  'Meta+ArrowUp': 'moveToBeginningOfDocument',
  'Meta+ArrowDown': 'moveToEndOfDocument',
  'Shift+Alt+ArrowLeft': 'moveWordLeftAndModifySelection',
  'Shift+Alt+ArrowRight': 'moveWordRightAndModifySelection',
  'Shift+Meta+ArrowLeft': 'moveToBeginningOfLineAndModifySelection',
  'Shift+Meta+ArrowRight': 'moveToEndOfLineAndModifySelection',
};

/** CDP's modifier bits, in the order shortcuts are written. */
const MODIFIERS = [
  [8, 'Shift'],
  [2, 'Control'],
  [1, 'Alt'],
  [4, 'Meta'],
] as const;

/** The editing command a key press stands for on the Mac, if any. */
export function macCommand(code: string, modifiers: number): string | undefined {
  const held = MODIFIERS.filter(([bit]) => modifiers & bit).map(([, name]) => name);
  return MAC_COMMANDS[[...held, code].join('+')];
}

const MOUSE_EVENTS = {
  down: 'mousePressed',
  up: 'mouseReleased',
  move: 'mouseMoved',
  wheel: 'mouseWheel',
} as const;

/** The key code Chrome expects for a key, if it needs one: letters and digits by their capital. */
export function keyCode(key: string): number | undefined {
  if (key in KEY_CODES) return KEY_CODES[key];
  if (/^[a-z0-9]$/i.test(key)) return key.toUpperCase().charCodeAt(0);
  return undefined;
}

/** Send what the user did in the live view to the page, as real input. Never logged. */
export async function dispatchInput(session: CDPSession, input: LiveInput): Promise<void> {
  if (input.type === 'text') {
    await session.send('Input.insertText', { text: input.text });
    return;
  }
  if (input.type === 'mouse') {
    await session.send('Input.dispatchMouseEvent', {
      type: MOUSE_EVENTS[input.event],
      x: input.x,
      y: input.y,
      button: input.button,
      buttons: input.buttons,
      clickCount: input.clickCount,
      deltaX: input.deltaX,
      deltaY: input.deltaY,
      modifiers: input.modifiers,
    });
    return;
  }
  const code = keyCode(input.key);
  const command = input.event === 'down' ? macCommand(input.code, input.modifiers) : undefined;
  await session.send('Input.dispatchKeyEvent', {
    // A key down that types text is a keyDown with text; one that doesn't is a rawKeyDown.
    type: input.event === 'up' ? 'keyUp' : input.text ? 'keyDown' : 'rawKeyDown',
    key: input.key,
    code: input.code,
    text: input.event === 'down' && input.text ? input.text : undefined,
    modifiers: input.modifiers,
    windowsVirtualKeyCode: code,
    nativeVirtualKeyCode: code,
    commands: command ? [command] : undefined,
  });
}
