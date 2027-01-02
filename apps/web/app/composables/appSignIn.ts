import type { AuthConfig, Connector, RegistryConnector } from '@tippi/protocol';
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

/** What to ask the user before an app connects, and where they can get help with it. */
export type AppQuestions = Pick<RegistryConnector, 'name' | 'inputs' | 'support'>;

/** An app to connect, by either route. */
export interface AppToConnect {
  name: string;
  brand: Brand;
  via: 'MCP' | 'Composio';
  /** What the app needs to know first, such as an API key. */
  asks?: AppQuestions;
  /** Asks the engine for the account; again, for a new page, when the user tries again. */
  begin: (answers?: Record<string, string>) => Promise<StartedSignIn>;
}

/** An MCP server that takes anyone is connected at once, with no page to sign in on. */
export const mcpSignIn = (connector: Connector): StartedSignIn => ({
  connector,
  redirectUrl: connector.signInUrl,
});

/** Asks which of the user's own Composio auth configs to use. Ones named alike show their IDs' ends. */
export function authConfigQuestion(name: string, choices: readonly AuthConfig[]): AppQuestions {
  const labels = choices.map((each) => each.name.trim());
  const options = choices.map(({ id }, index) => {
    const label = labels[index] ?? '';
    const isClear = label !== '' && labels.filter((each) => each === label).length === 1;
    return { value: id, label: isClear ? label : `${label} (…${id.slice(-6)})`.trim() };
  });
  return {
    name,
    inputs: [{ id: 'authConfigId', label: 'Your auth config in Composio', secret: false, options }],
  };
}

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
      if (last?.status === 'active') return connected(last);
      // The engine leaves one still pending alone, and would add another next to it.
      if (last?.status === 'pending' && !existing.has(last.id)) await connectors.remove(last.id);
      if (signal.aborted) return undefined;
      asked = begin(answers);
      started = await asked;
    } catch (error) {
      if (signal.aborted) return undefined;
      step.value = 'ready';
      problem.value = errorMessage(error);
      return undefined;
    }
    if (signal.aborted) return undefined;
    if (!started.redirectUrl) return connected(started.connector);
    show();
    return finished(started.connector.id, signal);
  }

  /** Connected without the browser: there is nothing left to cancel. */
  function connected(connector: Connector): Connector {
    step.value = 'ready';
    return connector;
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

  /**
   * Gives up: closes the window and takes back the account that was being added. Resolves to that
   * account if the user had connected it after all.
   */
  async function cancel(): Promise<Connector | undefined> {
    attempt.abort();
    step.value = 'cancelling';
    await browser.close();
    // Without a new page, as when trying again failed, the account is the last attempt's.
    const link = (await asked?.catch(() => undefined)) ?? started;
    if (!link || existing?.has(link.connector.id)) return undefined;
    // The user may have finished since the last check, even after tippi stopped waiting.
    const account = await current(link);
    if (account?.status === 'active') return account;
    if (account) await connectors.remove(account.id);
    return undefined;
  }

  /** Cancels, so that the user can answer differently. Resolves to what `cancel` does. */
  async function back(): Promise<Connector | undefined> {
    problem.value = undefined;
    try {
      const account = await cancel();
      asked = undefined;
      started = undefined;
      step.value = 'ready';
      return account;
    } catch (error) {
      // Not back to the questions: the account is still there, and going back again may work.
      step.value = 'failed';
      problem.value = errorMessage(error);
      return undefined;
    }
  }

  /** Stops asking, but leaves the browser window, if one opened: the sign-in may still finish. */
  async function leave() {
    if (step.value === 'opening') await cancel();
    else attempt.abort();
  }

  return { step, problem, start, show, cancel, back, leave };
}
