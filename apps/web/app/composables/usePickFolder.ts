/** The Mac app's handler that asks for a folder with the Mac's own panel (PickFolderBridge in the Swift shell). */
export interface PickFolderHandler {
  postMessage(body: null): Promise<unknown>;
}

function handler(): PickFolderHandler | undefined {
  const page = window as { webkit?: { messageHandlers?: { pickFolder?: PickFolderHandler } } };
  return page.webkit?.messageHandlers?.pickFolder;
}

/** The folder the user chose in the Mac's panel, by its full path, or undefined if they cancelled. */
export async function pickFolderWith(mac: PickFolderHandler): Promise<string | undefined> {
  const reply = await mac.postMessage(null);
  if (reply === null || reply === undefined) return undefined;
  if (typeof reply !== 'string' || !reply.startsWith('/')) {
    throw new Error('The Mac app sent an unexpected answer.');
  }
  return reply;
}

/**
 * Picks a folder with the Mac's own panel. Only the Mac app can: a browser never tells a page a
 * folder's path, so there this is undefined and the page asks for the path instead.
 */
export function usePickFolder(): (() => Promise<string | undefined>) | undefined {
  const mac = handler();
  return mac && (() => pickFolderWith(mac));
}
