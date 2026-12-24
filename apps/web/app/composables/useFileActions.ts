export type FileAction = 'reveal' | 'quickLook' | 'copy' | 'drag';

interface FileRequest {
  action: FileAction;
  path: string;
}

const handler = () => shellHandler<FileRequest>('fileActions');

/**
 * Show a project file in its folder or Quick Look (Mac only), copy it, or drag it out. Only in
 * the app: a browser can't reach files on disk.
 */
export function useFileActions() {
  const shell = handler();
  const tippi = useTippi();
  const toast = useToast();

  /** Without a `path`, the file is an artifact's version that isn't listed: deleted, most likely. */
  async function run(action: FileAction, projectId: string, path: string | undefined) {
    if (!shell) return;
    try {
      if (!path) throw new Error('It isn’t there any more. It may have been deleted.');
      const location = await tippi.projects.location(projectId, path);
      await shell.postMessage({ action, path: location.path });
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

  return {
    available: shell !== undefined,
    quickLook: shell !== undefined && platformWords().quickLook,
    run,
  };
}
