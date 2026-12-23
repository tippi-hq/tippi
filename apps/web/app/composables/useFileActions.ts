export type FileAction = 'reveal' | 'quickLook' | 'copy' | 'drag';

/** The Mac app's handler for a file on disk (FileActionsBridge in the Swift shell). */
export interface FileActionsHandler {
  postMessage(request: { action: FileAction; path: string }): Promise<unknown>;
}

function handler(): FileActionsHandler | undefined {
  const page = window as { webkit?: { messageHandlers?: { fileActions?: FileActionsHandler } } };
  return page.webkit?.messageHandlers?.fileActions;
}

/**
 * Show a project file in Finder or Quick Look, copy it, or drag it out. Only in the Mac app, and
 * not in one older than these: the engine and its pages update on their own.
 */
export function useFileActions() {
  const mac = handler();
  const tippi = useTippi();
  const toast = useToast();

  /** Without a `path`, the file is an artifact's version that isn't listed: deleted, most likely. */
  async function run(action: FileAction, projectId: string, path: string | undefined) {
    if (!mac) return;
    try {
      if (!path) throw new Error('It isn’t there any more. It may have been deleted.');
      const location = await tippi.projects.location(projectId, path);
      await mac.postMessage({ action, path: location.path });
      // With its name: text selected in a preview isn't what was copied.
      if (action === 'copy')
        toast.add({ title: `Copied ${path.split('/').at(-1)}`, color: 'success' });
    } catch (error) {
      toast.add({
        title: action === 'copy' ? 'Could not copy the file' : 'That didn’t work',
        description: errorMessage(error),
        color: 'error',
      });
    }
  }

  return { available: mac !== undefined, run };
}
