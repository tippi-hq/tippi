import type { ArtifactVersion } from '@tippi/protocol';
import type { TippiClient } from '@tippi/sdk';
import { type ShellHandler, shellHandler } from './shell.js';

/** Opens a file on disk, given its path. */
const handler = () => shellHandler<string>('openFile');

/**
 * Open a project file. The app opens the file itself, with its default app or shown in its
 * folder: a browser would get the engine's API URL, without the token it needs. Elsewhere the
 * file opens in a new tab, where the page's session reaches the engine.
 */
export async function openProjectFile(
  shell: ShellHandler<string> | undefined,
  projects: Pick<TippiClient['projects'], 'location' | 'contentUrl'>,
  projectId: string,
  path: string,
  openTab: (url: string) => void,
): Promise<void> {
  if (!shell) {
    openTab(projects.contentUrl(projectId, path));
    return;
  }
  const location = await projects.location(projectId, path);
  const reply = await shell.postMessage(location.path);
  if (reply !== 'opened' && reply !== 'revealed') {
    throw new Error('The app sent an unexpected answer.');
  }
}

/** Opens project files, and says so when one can't be opened. */
export function useOpenFile() {
  const tippi = useTippi();
  const toast = useToast();
  const inApp = handler() !== undefined;
  const phone = usePhoneFiles();

  function open(projectId: string, path: string) {
    if (onPhone) return bring('open', projectId, path);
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

  /** Has the phone open a project file with one of its apps, or keep a copy. */
  function bring(how: 'open' | 'save', projectId: string, path: string) {
    const name = path.split('/').at(-1) ?? path;
    void phone.bring(how, tippi.projects.contentUrl(projectId, path), name);
  }

  /** The same for one version of an artifact. */
  function bringVersion(how: 'open' | 'save', projectId: string, version: ArtifactVersion) {
    const name = version.file.split('/').at(-1) ?? version.file;
    void phone.bring(how, tippi.projects.versionUrl(projectId, version.id), name);
  }

  /** Open one version of an artifact. The app has its file; a tab gets the engine's copy. */
  function openVersion(projectId: string, version: ArtifactVersion) {
    if (onPhone) bringVersion('open', projectId, version);
    else if (inApp) open(projectId, version.file);
    else window.open(tippi.projects.versionUrl(projectId, version.id), '_blank', 'noopener');
  }

  return { inApp, open, openVersion, bring, bringVersion };
}
