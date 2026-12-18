import type { UpdateMode, UpdateStatus } from '@tippi/protocol';

/** Updates (TP-266): the engine's status, which its `updates` events keep current. */
export function useUpdates() {
  const tippi = useTippi();
  const toast = useToast();
  const status = useState<UpdateStatus | undefined>('updates', () => undefined);
  /** A ready build the user put off with Later: its banner stays away until a newer one. */
  const later = useState<number | undefined>('updates-later', () => undefined);

  /** Runs an engine call, showing a failure instead of dropping it. */
  async function act(title: string, call: () => Promise<void>) {
    try {
      await call();
    } catch (error) {
      toast.add({ title, description: errorMessage(error), color: 'error' });
    }
  }

  return {
    status,
    later,
    refresh: async () => {
      status.value = await tippi.updates.status();
    },
    check: () => act('Couldn’t check for updates', () => tippi.updates.check()),
    install: () => act('Couldn’t install the update', () => tippi.updates.install()),
    dismiss: () => act('Couldn’t dismiss the banner', () => tippi.updates.dismiss()),
    setInstall: (install: UpdateMode) =>
      act('Couldn’t save that', async () => {
        await tippi.updates.setSettings({ install });
        status.value = await tippi.updates.status();
      }),
  };
}
