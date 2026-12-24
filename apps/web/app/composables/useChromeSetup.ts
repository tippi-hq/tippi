import type { ChromeSetup } from '@tippi/protocol';

export const megabytes = (bytes: number) => Math.round(bytes / 1_000_000);

/** The Chrome agents browse with (TP-301), kept current by `browser.setup` events. */
export function useChromeSetup() {
  const tippi = useTippi();
  const toast = useToast();
  const setup = useState<ChromeSetup | undefined>('chrome-setup', () => undefined);

  async function act(title: string, call: () => Promise<void>) {
    try {
      await call();
    } catch (error) {
      toast.add({ title, description: errorMessage(error), color: 'error' });
    }
  }

  return {
    setup,
    refresh: () =>
      act('Couldn’t check Chrome', async () => {
        setup.value = await tippi.browser.setup();
      }),
    download: () => act('Couldn’t start the download', () => tippi.browser.download()),
    cancel: () => act('Couldn’t cancel the download', () => tippi.browser.cancel()),
  };
}

/** "82 of 291 MB". */
export function downloadProgress(setup: ChromeSetup): string {
  return `${megabytes(setup.received)} of ${megabytes(setup.total ?? setup.expected.download)} MB`;
}

/** All of Google's installer is here, and runs: only on Windows, where it can't be stopped. */
export function chromeInstalling(setup: ChromeSetup): boolean {
  return setup.installs && setup.total !== null && setup.received >= setup.total;
}
