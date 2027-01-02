import { type SignInKind, type SignInStatus, SubscriptionSourceKind } from '@tippi/protocol';
import { TippiApiError, type TippiClient } from '@tippi/sdk';

const POLL_MS = 1000;

/** Accounts the user signs in with, by the name they know them by. */
export const ACCOUNT_NAMES: Record<SignInKind, string> = {
  'claude-code': 'Claude',
  codex: 'ChatGPT',
  antigravity: 'Gemini',
  opencode: 'OpenCode',
  openrouter: 'OpenRouter',
};

/** The subscriptions the engine's computer can use, which may not be the one showing this. */
export async function offeredSubscriptions(models: Pick<TippiClient['models'], 'subscriptions'>) {
  try {
    return await models.subscriptions();
  } catch (error) {
    if (!(error instanceof TippiApiError && error.status === 404)) throw error;
    // A phone's page can be newer than this engine, which is from before OpenCode.
    return SubscriptionSourceKind.options.filter((kind) => kind !== 'opencode');
  }
}

/** What to show while a sign-in runs, and the browser's page once it is known. */
export interface SignInView {
  title: string;
  detail: string;
  /** From 0 to 100, or null while there is nothing to measure. */
  progress: number | null;
  url?: string;
  /** The browser shows it too. One that differs belongs to someone else's sign-in. */
  code?: string;
}

export function signInView(kind: SignInKind, status: SignInStatus): SignInView | undefined {
  const name = ACCOUNT_NAMES[kind];
  switch (status.state) {
    case 'starting':
      return {
        title: `Setting up ${thisComputer}…`,
        detail: `Checking for ${name}.`,
        progress: null,
      };
    case 'installing':
      return {
        title: `Setting up ${thisComputer}…`,
        detail: `Getting ready for ${name}. This happens once and can take a few minutes.`,
        progress: status.progress === null ? null : Math.round(status.progress * 100),
      };
    case 'signing-in': {
      // Where a sign-in has a code to compare, its address carries it, as RFC 8628 suggests.
      const code = (status.url && new URL(status.url).searchParams.get('user_code')) || undefined;
      return {
        title: `Sign in to ${name} in ${onPhone ? `the browser on ${thisComputer}` : 'your browser'}`,
        detail: code
          ? 'Approve it only if the page shows this same code.'
          : 'Come back here when you’re done.',
        code,
        progress: null,
        // The page returns to an address on the computer, which a phone can't reach.
        url: onPhone ? undefined : (status.url ?? undefined),
      };
    }
    default:
      return undefined;
  }
}

/** OpenRouter's page has to open where it returns to. The other accounts' CLIs open theirs on the computer. */
export const canSignInHere = (kind: SignInKind) => !(onPhone && kind === 'openrouter');

/** Signs in to one account at a time, and follows it until it ends (J1). */
export function useSignIn() {
  const tippi = useTippi();
  const kind = ref<SignInKind>();
  const status = ref<SignInStatus>({ state: 'idle' });
  const view = computed(() => kind.value && signInView(kind.value, status.value));
  let attempt = 0;

  /** The source it added, or nothing when the user cancelled. Rejects when it failed. */
  async function signIn(account: SignInKind): Promise<string | undefined> {
    const own = ++attempt;
    // Not what the last one showed.
    status.value = { state: 'starting' };
    kind.value = account;
    try {
      const started = await tippi.models.signIn(account);
      if (own !== attempt) return undefined;
      status.value = started;
      let opened = false;
      while (own === attempt) {
        const now = status.value;
        if (now.state === 'ready') return now.sourceId;
        if (now.state === 'failed') throw new Error(now.error);
        if (now.state === 'idle') return undefined;
        // A subscription's CLI opens the browser itself; OpenRouter has no CLI.
        if (account === 'openrouter' && now.state === 'signing-in' && now.url && !opened) {
          opened = true;
          window.open(now.url, '_blank', 'noopener');
        }
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
        const next = await tippi.models.signInStatus(account).catch((error: unknown) => {
          // A phone loses its connection while the user is at the computer. The sign-in goes on there.
          if (onPhone && wasLost(error)) return status.value;
          throw error;
        });
        if (own === attempt) status.value = next;
      }
      return undefined;
    } catch (error) {
      // The user left or cancelled: no longer theirs to hear about.
      if (own !== attempt) return undefined;
      // Nobody follows it any more, so it must not finish by itself. The first error is the one to show.
      await cancel().catch(() => undefined);
      throw error;
    } finally {
      if (own === attempt) kind.value = undefined;
    }
  }

  /** Stops following the sign-in, which goes on in the engine. */
  function leave() {
    attempt++;
    kind.value = undefined;
  }

  /** The one of `kinds` whose sign-in still runs since the user left, to follow again with `signIn`. */
  async function running(kinds: readonly SignInKind[]): Promise<SignInKind | undefined> {
    const own = attempt;
    const statuses = await Promise.all(kinds.map((each) => tippi.models.signInStatus(each)));
    if (own !== attempt) return undefined;
    return kinds.find((each, at) => {
      const status = statuses[at];
      return status && signInView(each, status);
    });
  }

  async function cancel() {
    const account = kind.value;
    leave();
    if (account) await tippi.models.cancelSignIn(account);
  }

  return { kind, view, signIn, running, leave, cancel };
}
