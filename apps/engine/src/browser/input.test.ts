import type { CDPSession } from 'patchright-core';
import { describe, expect, it } from 'vitest';
import { dispatchInput, keyCode, macCommand } from './input.js';

function recorder() {
  const sent: { method: string; params: unknown }[] = [];
  const session = {
    send: async (method: string, params: unknown) => {
      sent.push({ method, params });
    },
  };
  // Only `send` is used.
  return { sent, session: session as unknown as CDPSession };
}

describe('keyCode', () => {
  it('gives the key codes Chrome reads for keys that don’t type', () => {
    expect(keyCode('Enter')).toBe(13);
    expect(keyCode('Backspace')).toBe(8);
    expect(keyCode('a')).toBe(65);
    expect(keyCode('7')).toBe(55);
    expect(keyCode('é')).toBeUndefined();
  });
});

describe('dispatchInput', () => {
  it('names the Mac editing command a shortcut stands for', () => {
    expect(macCommand('KeyA', 4)).toBe('selectAll');
    expect(macCommand('Backspace', 1)).toBe('deleteWordBackward');
    expect(macCommand('ArrowLeft', 9)).toBe('moveWordLeftAndModifySelection');
    expect(macCommand('KeyA', 0)).toBeUndefined();
    expect(macCommand('KeyA', 2)).toBeUndefined();
  });

  it('sends ⌘A as Select All, which the page alone wouldn’t do', async () => {
    const { sent, session } = recorder();
    const press = { type: 'key', key: 'a', code: 'KeyA', text: '', modifiers: 4 } as const;
    await dispatchInput(session, { ...press, event: 'down' });
    await dispatchInput(session, { ...press, event: 'up' });
    expect(sent.map(({ params }) => params)).toMatchObject([
      { type: 'rawKeyDown', commands: ['selectAll'] },
      { type: 'keyUp', commands: undefined },
    ]);
  });

  it('types a key that makes text, and presses one that doesn’t', async () => {
    const { sent, session } = recorder();
    await dispatchInput(session, {
      type: 'key',
      event: 'down',
      key: 'a',
      code: 'KeyA',
      text: 'a',
      modifiers: 0,
    });
    await dispatchInput(session, {
      type: 'key',
      event: 'down',
      key: 'Tab',
      code: 'Tab',
      text: '',
      modifiers: 0,
    });
    await dispatchInput(session, {
      type: 'key',
      event: 'up',
      key: 'a',
      code: 'KeyA',
      text: '',
      modifiers: 0,
    });
    expect(sent.map(({ params }) => params)).toMatchObject([
      { type: 'keyDown', key: 'a', text: 'a', windowsVirtualKeyCode: 65 },
      { type: 'rawKeyDown', key: 'Tab', text: undefined, windowsVirtualKeyCode: 9 },
      { type: 'keyUp', key: 'a', text: undefined },
    ]);
  });

  it('sends clicks, drags and pasted text as real input', async () => {
    const { sent, session } = recorder();
    const click = {
      x: 10,
      y: 20,
      button: 'left',
      buttons: 1,
      clickCount: 1,
      deltaX: 0,
      deltaY: 0,
      modifiers: 0,
    } as const;
    const drag = { ...click, x: 40, button: 'none', clickCount: 0 } as const;
    await dispatchInput(session, { type: 'mouse', event: 'down', ...click });
    // A move with the left button still held: a slider follows it.
    await dispatchInput(session, { type: 'mouse', event: 'move', ...drag });
    await dispatchInput(session, { type: 'text', text: 'pasted' });
    expect(sent).toEqual([
      { method: 'Input.dispatchMouseEvent', params: { type: 'mousePressed', ...click } },
      { method: 'Input.dispatchMouseEvent', params: { type: 'mouseMoved', ...drag } },
      { method: 'Input.insertText', params: { text: 'pasted' } },
    ]);
  });
});
