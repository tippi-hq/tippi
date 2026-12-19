import type { PermissionMode } from '@tippi/protocol';

/** The two modes as the user reads them (SAFE-2). */
export const PERMISSION_MODES: {
  label: string;
  value: PermissionMode;
  description: string;
  icon: string;
}[] = [
  {
    label: 'Manual',
    value: 'manual',
    description:
      'Asks the first time each app action is used in a chat, and before anything risky.',
    icon: 'i-tabler-hand-stop',
  },
  {
    label: 'Auto',
    value: 'auto',
    description:
      'Works on its own, and asks only before something that could break or can’t be undone.',
    icon: 'i-tabler-bolt',
  },
];

/** The app-wide default mode: chats take their own, else their agent's, else this one. */
export function usePermissionMode() {
  const tippi = useTippi();
  const toast = useToast();
  const mode = useState<PermissionMode | undefined>('permission-mode', () => undefined);
  return {
    mode,
    load: async () => {
      mode.value = (await tippi.permissions.settings()).mode;
    },
    set: async (next: PermissionMode) => {
      try {
        await tippi.permissions.setSettings({ mode: next });
        mode.value = next;
      } catch (error) {
        toast.add({ title: 'That didn’t save', description: errorMessage(error), color: 'error' });
      }
    },
  };
}
