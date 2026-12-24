import type { PairingCodes, PairingState, PhonesStatus, ShowCodes } from '@tippi/protocol';
import { encode } from 'uqr';

/** The paired phones and the relay (RLY-5, RLY-9), kept current by `phones` events. */
export function usePhones() {
  const tippi = useTippi();
  const toast = useToast();
  const status = useState<PhonesStatus | undefined>('phones', () => undefined);

  /** Whether it worked. A failure is shown, not thrown. */
  async function act(title: string, call: () => Promise<void>): Promise<boolean> {
    try {
      await call();
      return true;
    } catch (error) {
      toast.add({ title, description: errorMessage(error), color: 'error' });
      return false;
    }
  }

  const read = async () => {
    const before = status.value;
    const answer = await tippi.phones.status();
    // An event that arrived meanwhile is newer than this answer.
    if (status.value === before) status.value = answer;
  };

  return {
    status,
    refresh: () => act('Couldn’t load your phones', read),
    /** New codes, with the status they belong to: an old pairing's result must not show with them. */
    showCodes: async (show: ShowCodes): Promise<PairingCodes> => {
      const codes = await tippi.phones.showCodes(show);
      await read();
      return codes;
    },
    hideCodes: () => act('Couldn’t end the pairing codes', () => tippi.phones.hideCodes()),
    unpair: (id: string) =>
      act('Couldn’t unpair the phone', async () => {
        // Read again also when it fails, since the phone may have gone by itself.
        await tippi.phones.unpair(id).finally(read);
      }),
    setRelay: (url: string) =>
      act('Couldn’t change the relay', async () => {
        await tippi.phones.setRelay(url);
        await read();
      }),
  };
}

/**
 * What to say when codes stop working. Undefined while they work, and once a phone is paired. Only a
 * code to type can be guessed.
 */
export function pairingTrouble(state: PairingState, hadTyped: boolean): string | undefined {
  switch (state) {
    case 'failed':
      return hadTyped
        ? 'A device used a code but didn’t finish pairing. If it wasn’t yours, someone may have guessed or seen the code. They aren’t paired. A QR code can’t be guessed.'
        : 'A device used the QR code but didn’t finish pairing. If it wasn’t yours, someone may have seen the code. They aren’t paired.';
    case 'expired':
      return 'Time ran out. Codes work for 5 minutes.';
    case 'idle':
      return 'This pairing has ended. It may have been started again in another window.';
    case 'lost':
      return 'The connection to the relay dropped, which ended this pairing.';
    default:
      return undefined;
  }
}

/** A QR code as an SVG path of dark squares, and how many squares wide it is with its border. */
export function qrPath(text: string): { path: string; size: number } {
  // Scanners need a light border four squares wide around the code.
  const { data, size } = encode(text, { ecc: 'M', border: 4 });
  const path = data.flatMap((row, y) => row.map((dark, x) => (dark ? `M${x} ${y}h1v1h-1z` : '')));
  return { path: path.join(''), size };
}
