import type { Connector, RegistryConnector } from '@tippi/protocol';
import type { TippiClient } from '@tippi/sdk';
import { ref } from 'vue';
import type { Brand } from './logos.js';
import { type ShellHandler, shellHandler } from './shell.js';

const POLL_MS = 2000;
/** As long as the engine keeps a sign-in open. */
const LIMIT_MS = 10 * 60 * 1000;

/** An account being connected, and the page to sign in on, if it needs one. */
export interface StartedSignIn {
  connector: Connector;
  redirectUrl?: string;
}

/** An app to connect, by either route. */
export interface AppToConnect {
  name: string;
  brand: Brand;
  via: 'MCP' | 'Composio';
  /** A ready-made connector that asks the user something first, such as an API key. */
  asks?: RegistryConnector;
  /** Asks the engine for the account; again, for a new page, when the user tries again. */
  begin: (answers?: Record<string, string>) => Promise<StartedSignIn>;
}

/** An MCP server that takes anyone is connected at once, with no page to sign in on. */
export const mcpSignIn = (connector: Connector): StartedSignIn => ({
  connector,
  redirectUrl: connector.signInUrl,
});

/** The browser window a sign-in happens in. */
export interface SignInWindow {
  /** Whether tippi can close it: the Mac app can, but no page can close a tab of the browser's. */
  closes: boolean;
  /** Opens the page. Where tippi can tell, `onGone` hears that the window is gone. */
  open(url: string, onGone: () => void): void;
  close(): Promise<void>;
}

export function signInWindow(
  shell: ShellHandler<string | null> | undefined = shellHandler('signIn'),
  openTab: (url: string) => void = (url) => window.open(url, '_blank', 'noopener'),
): SignInWindow {
  if (!shell) return { closes: false, open: openTab, close: async () => {} };
  return {
    closes: true,
    // A Mac that can't show the window still has a browser: the user closes that tab themselves.
    open: (url, onGone) => void shell.postMessage(url).then(onGone, () => openTab(url)),
    close: async () => {
      await shell.postMessage(null);
    },
  };
}

/** An MCP server's page comes back to the engine's computer, so a phone leaves it to that one. */
export const elsewhere: SignInWindow = { closes: false, open: () => {}, close: async () => {} };

/**
 * - `ready`: the user hasn't been sent to the browser yet
 * - `opening`: asking for the sign-in page
 * - `waiting`: signing in, in the browser
 * - `left`: the user closed the window, perhaps after finishing
 * - `failed`: the sign-in was refused, or took too long
 * - `cancelling`: taking back the account, which Composio may be slow to do
 */
export type SignInStep = 'ready' | 'opening' | 'waiting' | 'left' | 'failed' | 'cancelling';

/** Signs in to one app: opens its page in the browser, and asks the engine until it is done. */
export function appSignIn(
  connectors: Pick<TippiClient['connectors'], 'list' | 'refresh' | 'remove'>,
  browser: SignInWindow,
  begin: AppToConnect['begin'],
) {
  const step = ref<SignInStep>('ready');
  const problem = ref<string>();
  let attempt = new AbortController();
  let asked: Promise<StartedSignIn> | undefined;
  let started: StartedSignIn | undefined;
  /** The accounts from before: the engine may try a failed one of those again. */
  let existing: ReadonlySet<string> | undefined;
  let windows = 0;

  /** Opens the sign-in page, again if the user lost it. */
  function show() {
    if (!started?.redirectUrl) return;
    const { signal } = attempt;
    windows += 1;
    const opened = windows;
    step.value = 'waiting';
    browser.open(started.redirectUrl, () => {
      // Opening the page again closes the window before it: that isn't the user leaving.
      if (opened === windows && !signal.aborted && step.value === 'waiting') step.value = 'left';
    });
  }

  /** The account as it is now, or as tippi last knew it when Composio can't say. */
  async function current({ connector }: StartedSignIn): Promise<Connector | undefined> {
    const all = await connectors.refresh().catch(() => connectors.list());
    return all.find((each) => each.id === connector.id);
  }

  /** Resolves to the connected account, or to nothing if the sign-in failed or was cancelled. */
  async function start(answers?: Record<string, string>): Promise<Connector | undefined> {
    attempt = new AbortController();
    const { signal } = attempt;
    step.value = 'opening';
    problem.value = undefined;
    try {
      existing ??= new Set((await connectors.list()).map((each) => each.id));
      // Trying again replaces the last attempt, which the user may have finished since.
      const last = started && (await current(started));
      if (signal.aborted) return undefined;
      if (last?.status === 'active') return last;
      asked = begin(answers);
      started = await asked;
    } catch (error) {
      if (signal.aborted) return undefined;
      step.value = 'ready';
      problem.value = errorMessage(error);
      return undefined;
    }
    if (signal.aborted) return undefined;
    if (!started.redirectUrl) return started.connector;
    show();
    return finished(started.connector.id, signal);
  }

  async function finished(id: string, signal: AbortSignal): Promise<Connector | undefined> {
    const deadline = Date.now() + LIMIT_MS;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
      if (signal.aborted) return undefined;
      let connector: Connector | undefined;
      try {
        connector = (await connectors.refresh()).find((each) => each.id === id);
        problem.value = undefined;
      } catch (error) {
        if (signal.aborted) return undefined;
        // The user may be mid-sign-in: say so, and ask again.
        problem.value = errorMessage(error);
        continue;
      }
      if (signal.aborted) return undefined;
      if (connector?.status === 'pending') continue;
      if (connector?.status !== 'active') break;
      attempt.abort();
      await browser.close();
      return connector;
    }
    step.value = 'failed';
    await browser.close();
    return undefined;
  }

  /** Gives up: closes the window and takes back the account that was being added. */
  async function cancel() {
    attempt.abort();
    step.value = 'cancelling';
    await browser.close();
    // Without a new page, as when trying again failed, the account is the last attempt's.
    const link = (await asked?.catch(() => undefined)) ?? started;
    if (!link || existing?.has(link.connector.id)) return;
    // The user may have finished since the last check, even after tippi stopped waiting.
    const account = await current(link);
    if (account && account.status !== 'active') await connectors.remove(account.id);
  }

  /** Takes back the account, so that the user can answer differently and start again. */
  async function back() {
    try {
      await cancel();
      asked = undefined;
      started = undefined;
    } finally {
      step.value = 'ready';
      problem.value = undefined;
    }
  }

  /** Stops asking, but leaves the browser window, if one opened: the sign-in may still finish. */
  async function leave() {
    if (step.value === 'opening') await cancel();
    else attempt.abort();
  }

  return { step, problem, start, show, cancel, back, leave };
}
