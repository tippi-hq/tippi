import { beforeEach, describe, expect, it, vi } from 'vitest';
import { effectScope } from 'vue';

// Nuxt UI's shortcuts listen on the window and read the focused element: stand in the little
// they use, before they load, so the real `defineShortcuts` runs.
const document: { activeElement: { tagName: string; name?: string } } = {
  activeElement: { tagName: 'BODY' },
};
const window = Object.assign(new EventTarget(), { document });
vi.stubGlobal('window', window);
vi.stubGlobal('document', document);
const navigateTo = vi.fn();
vi.stubGlobal('navigateTo', navigateTo);
const { defineShortcuts } = await import('@nuxt/ui/composables/defineShortcuts');
vi.stubGlobal('defineShortcuts', defineShortcuts);
const { CHAT_BOX_NAME, useAppShortcuts } = await import('../app/composables/useAppShortcuts.js');

beforeEach(() => {
  navigateTo.mockClear();
});

/** ⌘N with focus in the given field. Off a Nuxt build Nuxt UI assumes a non-Mac, where ⌘ is Ctrl. */
function pressNewChatIn(field: { tagName: string; name?: string }) {
  document.activeElement = field;
  const scope = effectScope();
  scope.run(useAppShortcuts);
  const event = Object.assign(new Event('keydown', { cancelable: true }), {
    key: 'n',
    code: 'KeyN',
    ctrlKey: true,
    metaKey: false,
    altKey: false,
    shiftKey: false,
  });
  window.dispatchEvent(event);
  scope.stop();
}

describe('app shortcuts', () => {
  it('opens one new chat with ⌘N when no text field has focus', () => {
    pressNewChatIn({ tagName: 'BODY' });
    expect(navigateTo).toHaveBeenCalledOnce();
    expect(navigateTo).toHaveBeenCalledWith('/');
  });

  it('opens one new chat with ⌘N while typing in the chat box', () => {
    pressNewChatIn({ tagName: 'TEXTAREA', name: CHAT_BOX_NAME });
    expect(navigateTo).toHaveBeenCalledOnce();
    expect(navigateTo).toHaveBeenCalledWith('/');
  });

  it('leaves ⌘N alone in other text fields, such as forms', () => {
    pressNewChatIn({ tagName: 'TEXTAREA' });
    expect(navigateTo).not.toHaveBeenCalled();
  });
});
