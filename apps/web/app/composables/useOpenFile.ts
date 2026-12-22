import type { ArtifactVersion } from '@tippi/protocol';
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
 * Open a project file. The Mac app opens the file itself, with its default app or shown in
 * Finder: a browser would get the engine's API URL, without the token it needs. Elsewhere the
 * file opens in a new tab, where the page's session reaches the engine.
 */
export async function openProjectFile(
  mac: OpenFileHandler | undefined,
  projects: Pick<TippiClient['projects'], 'location' | 'contentUrl'>,
  projectId: string,
  path: string,
  openTab: (url: string) => void,
): Promise<void> {
  if (!mac) {
    openTab(projects.contentUrl(projectId, path));
    return;
  }
  const location = await projects.location(projectId, path);
  const reply = await mac.postMessage(location.path);
  if (reply !== 'opened' && reply !== 'revealed') {
    throw new Error('The Mac app sent an unexpected answer.');
  }
}

/** Opens project files, and says so when one can't be opened. */
export function useOpenFile() {
  const tippi = useTippi();
  const toast = useToast();
  const inMacApp = handler() !== undefined;

  function open(projectId: string, path: string) {
    openProjectFile(handler(), tippi.projects, projectId, path, (url) =>
      window.open(url, '_blank', 'noopener'),
    ).catch((error: unknown) =>
      toast.add({
        title: 'Could not open the file',
        description: errorMessage(error),
        color: 'error',
      }),
    );
  }

  /** Open one version of an artifact. The Mac app has its file; a tab gets the engine's copy. */
  function openVersion(projectId: string, version: ArtifactVersion) {
    if (inMacApp) open(projectId, version.file);
    else window.open(tippi.projects.versionUrl(projectId, version.id), '_blank', 'noopener');
  }

  return { inMacApp, open, openVersion };
}
