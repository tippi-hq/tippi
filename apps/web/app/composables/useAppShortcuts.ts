/** The chat box's field name, which lets shortcuts tell it from other text fields. */
export const CHAT_BOX_NAME = 'chat-box';

/** Shortcuts that work anywhere in the app. */
export function useAppShortcuts() {
  const newChat = () => navigateTo('/');
  // ⌘N (Ctrl+N on Windows and Linux) works with no text field focused, and from the chat box,
  // where focus usually is. Other fields, such as forms, keep it off. Nuxt UI takes one or the
  // other per shortcut, hence two.
  defineShortcuts({ meta_n: newChat });
  defineShortcuts({ meta_n: { usingInput: CHAT_BOX_NAME, handler: newChat } });
}
