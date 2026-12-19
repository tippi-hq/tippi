import type { TippiClient } from '@tippi/sdk';

/** The Mac app's handler that opens a file on disk (OpenFileBridge in the Swift shell). */
export interface OpenFileHandler {
  postMessage(path: string): Promise<unknown>;
}

function handler(): OpenFileHandler | undefined {
  const page = window as { webkit?: { messageHandlers?: { openFile?: OpenFileHandler } } };
  return page.webkit?.messageHandlers?.openFile;
}

/**
 * Open a workspace file. The Mac app opens the file itself, with its default app or shown in
 * Finder: a browser would get the engine's API URL, without the token it needs. Elsewhere the
 * file opens in a new tab, where the page's session reaches the engine.
 */
export async function openWorkspaceFile(
  mac: OpenFileHandler | undefined,
  workspaces: Pick<TippiClient['workspaces'], 'location' | 'contentUrl'>,
  workspaceId: string,
  path: string,
  openTab: (url: string) => void,
): Promise<void> {
  if (!mac) {
    openTab(workspaces.contentUrl(workspaceId, path));
    return;
  }
  const location = await workspaces.location(workspaceId, path);
  const reply = await mac.postMessage(location.path);
  if (reply !== 'opened' && reply !== 'revealed') {
    throw new Error('The Mac app sent an unexpected answer.');
  }
}

/** Opens workspace files, and says so when one can't be opened. */
export function useOpenFile() {
  const tippi = useTippi();
  const toast = useToast();
  const inMacApp = handler() !== undefined;

  function open(workspaceId: string, path: string) {
    openWorkspaceFile(handler(), tippi.workspaces, workspaceId, path, (url) =>
      window.open(url, '_blank', 'noopener'),
    ).catch((error: unknown) =>
      toast.add({
        title: 'Could not open the file',
        description: errorMessage(error),
        color: 'error',
      }),
    );
  }

  return { inMacApp, open };
}
