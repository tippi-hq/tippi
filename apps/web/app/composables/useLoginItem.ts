/** The Mac app's handler for "Open tippi at login" (LoginItemBridge in the Swift shell). */
interface LoginItemHandler {
  postMessage(body: boolean | 'status'): Promise<unknown>;
}

function handler(): LoginItemHandler | undefined {
  const page = window as { webkit?: { messageHandlers?: { loginItem?: LoginItemHandler } } };
  return page.webkit?.messageHandlers?.loginItem;
}

/** Whether tippi opens at login. Only the Mac app can tell, so elsewhere `available` is false. */
export function useLoginItem() {
  const available = handler() !== undefined;
  const enabled = ref(false);

  async function ask(body: boolean | 'status') {
    const found = handler();
    if (!found) return;
    const reply = await found.postMessage(body);
    if (typeof reply !== 'boolean') throw new Error('The Mac app sent an unexpected login state.');
    enabled.value = reply;
  }

  return { available, enabled, read: () => ask('status'), set: (on: boolean) => ask(on) };
}
