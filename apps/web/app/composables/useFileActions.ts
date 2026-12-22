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

  async function run(action: FileAction, projectId: string, path: string) {
    if (!mac) return;
    try {
      const location = await tippi.projects.location(projectId, path);
      await mac.postMessage({ action, path: location.path });
      if (action === 'copy') toast.add({ title: 'Copied', color: 'success' });
    } catch (error) {
      toast.add({ title: 'That didn’t work', description: errorMessage(error), color: 'error' });
    }
  }

  return { available: mac !== undefined, run };
}
