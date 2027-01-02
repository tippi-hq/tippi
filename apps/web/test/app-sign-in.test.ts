import type { Connector } from '@tippi/protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  appSignIn,
  authConfigQuestion,
  mcpSignIn,
  signInWindow,
} from '../app/composables/appSignIn.js';

vi.stubGlobal('errorMessage', (error: unknown) => (error instanceof Error ? error.message : ''));

const POLL_MS = 2000;
const URL = 'https://connect.composio.dev/link/lk_1';
const connector = (status: Connector['status']): Connector => ({
  id: '01JH7Z4ZP8Q8M2G0Q3S6V9W1XY',
  key: 'gmail',
  kind: 'composio',
  name: 'Gmail',
  label: '',
  status,
  detail: 'gmail',
  permissions: { tools: [], scopes: [] },
  createdAt: 1,
});

/** An engine whose sign-in is at `status`, and a browser that remembers its open window. */
function setup(existing: Connector[] = []) {
  const engine = { status: 'pending' as Connector['status'] };
  const connectors = {
    list: vi.fn(async () => existing),
    connect: vi.fn(async (_answers?: Record<string, string>) => ({
      connector: connector('pending'),
      redirectUrl: URL,
    })),
    refresh: vi.fn(async () => [connector(engine.status)]),
    remove: vi.fn(async () => {}),
  };
  const shown: { url: string; gone: () => void }[] = [];
  const browser = {
    closes: true,
    open: vi.fn((url: string, gone: () => void) => void shown.push({ url, gone })),
    close: vi.fn(async () => shown.at(-1)?.gone()),
  };
  return {
    engine,
    connectors,
    browser,
    shown,
    signIn: appSignIn(connectors, browser, connectors.connect),
  };
}

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe('choosing an auth config', () => {
  it('lists them by name, and tells ones named alike or not at all apart by ID', () => {
    const { name, inputs } = authConfigQuestion('Gmail', [
      { id: 'ac_aaaaaa111111', name: 'Work' },
      { id: 'ac_bbbbbb222222', name: 'Home' },
      { id: 'ac_cccccc333333', name: 'Home ' },
      { id: 'ac_dddddd444444', name: ' ' },
    ]);
    expect(name).toBe('Gmail');
    expect(inputs).toHaveLength(1);
    expect(inputs?.[0]).toMatchObject({ id: 'authConfigId', secret: false });
    expect(inputs?.[0]?.options).toEqual([
      { value: 'ac_aaaaaa111111', label: 'Work' },
      { value: 'ac_bbbbbb222222', label: 'Home (…222222)' },
      { value: 'ac_cccccc333333', label: 'Home (…333333)' },
      { value: 'ac_dddddd444444', label: '(…444444)' },
    ]);
  });
});

describe('signing in to an app', () => {
  it('waits for the browser, then closes its window and gives the account', async () => {
    const { engine, browser, shown, signIn } = setup();
    const result = signIn.start();
    await vi.advanceTimersByTimeAsync(POLL_MS * 3);
    expect(shown.map((each) => each.url)).toEqual([URL]);
    expect(signIn.step.value).toBe('waiting');
    expect(browser.close).not.toHaveBeenCalled();

    engine.status = 'active';
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(await result).toMatchObject({ key: 'gmail', status: 'active' });
    expect(browser.close).toHaveBeenCalledOnce();
  });

  it('still connects when the user finishes and closes the window first', async () => {
    const { engine, shown, signIn } = setup();
    const result = signIn.start();
    await vi.advanceTimersByTimeAsync(0);
    shown[0]?.gone();
    expect(signIn.step.value).toBe('left');
    engine.status = 'active';
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(await result).toMatchObject({ status: 'active' });
  });

  it('connects an MCP server that wants no sign-in at once, without a window', async () => {
    const { connectors, browser } = setup();
    const signIn = appSignIn(connectors, browser, async () => mcpSignIn(connector('active')));
    expect(await signIn.start()).toMatchObject({ status: 'active' });
    expect(browser.open).not.toHaveBeenCalled();
    // Nor is there anything to cancel once its dialog closes.
    await signIn.leave();
    expect(browser.close).not.toHaveBeenCalled();
  });

  it('opens the same page again, and ignores the window it replaced', async () => {
    const { connectors, shown, signIn } = setup();
    void signIn.start();
    await vi.advanceTimersByTimeAsync(0);
    signIn.show();
    shown[0]?.gone();
    expect(shown.map((each) => each.url)).toEqual([URL, URL]);
    expect(connectors.connect).toHaveBeenCalledOnce();
    expect(signIn.step.value).toBe('waiting');
  });

  it('says so when the sign-in fails, and closes the window', async () => {
    const { engine, browser, signIn } = setup();
    const result = signIn.start();
    engine.status = 'failed';
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(await result).toBeUndefined();
    expect(signIn.step.value).toBe('failed');
    expect(browser.close).toHaveBeenCalledOnce();
  });

  it('gives up after ten minutes', async () => {
    const { signIn } = setup();
    const result = signIn.start();
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000 + POLL_MS);
    expect(await result).toBeUndefined();
    expect(signIn.step.value).toBe('failed');
  });

  it('keeps asking when one check fails', async () => {
    const { engine, connectors, signIn } = setup();
    connectors.refresh.mockRejectedValueOnce(new Error('Composio is down'));
    const result = signIn.start();
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(signIn.problem.value).toBe('Composio is down');
    expect(signIn.step.value).toBe('waiting');
    engine.status = 'active';
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(await result).toMatchObject({ status: 'active' });
    expect(signIn.problem.value).toBeUndefined();
  });

  it('can be started again when the sign-in page could not be made', async () => {
    const { connectors, browser, signIn } = setup();
    connectors.connect.mockRejectedValueOnce(new Error('Composio: no such toolkit'));
    expect(await signIn.start()).toBeUndefined();
    expect(signIn.step.value).toBe('ready');
    expect(signIn.problem.value).toBe('Composio: no such toolkit');
    expect(browser.open).not.toHaveBeenCalled();
  });

  it('closes the window and takes the account back when cancelled', async () => {
    const { connectors, browser, signIn } = setup();
    const result = signIn.start();
    await vi.advanceTimersByTimeAsync(0);
    await signIn.cancel();
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(await result).toBeUndefined();
    expect(browser.close).toHaveBeenCalledOnce();
    expect(connectors.remove).toHaveBeenCalledExactlyOnceWith(connector('pending').id);
  });

  it('keeps an account the user finished connecting, even after giving up on it', async () => {
    const { engine, connectors, signIn } = setup();
    const result = signIn.start();
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000 + POLL_MS);
    await result;
    engine.status = 'active';
    await signIn.cancel();
    expect(connectors.remove).not.toHaveBeenCalled();
  });

  it('finds, on trying again, that the user had finished after all', async () => {
    const { engine, connectors, signIn } = setup();
    void signIn.start();
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000 + POLL_MS);
    engine.status = 'active';
    expect(await signIn.start()).toMatchObject({ status: 'active' });
    expect(connectors.connect).toHaveBeenCalledOnce();
  });

  it('takes the account back even when Composio can’t say how it is', async () => {
    const { connectors, signIn } = setup();
    void signIn.start();
    await vi.advanceTimersByTimeAsync(0);
    connectors.refresh.mockRejectedValueOnce(new Error('Composio is down'));
    connectors.list.mockResolvedValueOnce([connector('pending')]);
    await signIn.cancel();
    expect(connectors.remove).toHaveBeenCalledExactlyOnceWith(connector('pending').id);
  });

  it('keeps an account tippi already knows is connected when Composio can’t say', async () => {
    const { connectors, signIn } = setup();
    void signIn.start();
    await vi.advanceTimersByTimeAsync(0);
    connectors.refresh.mockRejectedValueOnce(new Error('Composio is down'));
    connectors.list.mockResolvedValueOnce([connector('active')]);
    await signIn.cancel();
    expect(connectors.remove).not.toHaveBeenCalled();
  });

  it('says nothing about a check that fails after cancelling', async () => {
    const { connectors, signIn } = setup();
    const check = Promise.withResolvers<Connector[]>();
    const result = signIn.start();
    connectors.refresh.mockReturnValueOnce(check.promise);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    const cancelled = signIn.cancel();
    check.reject(new Error('Composio is down'));
    await cancelled;
    expect(await result).toBeUndefined();
    expect(signIn.problem.value).toBeUndefined();
    expect(signIn.step.value).toBe('cancelling');
  });

  it('keeps an account from before that it was trying again', async () => {
    const { connectors, signIn } = setup([connector('failed')]);
    void signIn.start();
    await vi.advanceTimersByTimeAsync(0);
    await signIn.cancel();
    expect(connectors.remove).not.toHaveBeenCalled();
  });

  it('takes back a failed account when trying again fails too', async () => {
    const { engine, connectors, signIn } = setup();
    void signIn.start();
    engine.status = 'failed';
    await vi.advanceTimersByTimeAsync(POLL_MS);
    connectors.connect.mockRejectedValueOnce(new Error('offline'));
    await signIn.start();
    await signIn.cancel();
    expect(connectors.remove).toHaveBeenCalledExactlyOnceWith(connector('failed').id);
  });

  it('takes the account back before the user answers differently, then starts anew', async () => {
    const { engine, connectors, browser, signIn } = setup();
    const first = signIn.start({ region: 'in' });
    await vi.advanceTimersByTimeAsync(0);
    await signIn.back();
    expect(signIn.step.value).toBe('ready');
    expect(browser.close).toHaveBeenCalledOnce();
    expect(connectors.remove).toHaveBeenCalledExactlyOnceWith(connector('pending').id);

    const second = signIn.start({ region: 'us' });
    engine.status = 'active';
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(await first).toBeUndefined();
    expect(await second).toMatchObject({ status: 'active' });
    expect(connectors.connect.mock.calls).toEqual([[{ region: 'in' }], [{ region: 'us' }]]);
  });

  it('has nothing left to take back after going back', async () => {
    const { connectors, signIn } = setup();
    void signIn.start();
    await vi.advanceTimersByTimeAsync(0);
    await signIn.back();
    await signIn.cancel();
    expect(connectors.remove).toHaveBeenCalledOnce();
  });

  it('gives the account if the user had finished connecting it before going back', async () => {
    const { engine, connectors, signIn } = setup();
    void signIn.start();
    await vi.advanceTimersByTimeAsync(0);
    engine.status = 'active';
    expect(await signIn.back()).toMatchObject({ status: 'active' });
    expect(connectors.remove).not.toHaveBeenCalled();
  });

  it('leaves no account behind when going back failed and the user starts again', async () => {
    const { connectors, signIn } = setup();
    void signIn.start({ region: 'in' });
    await vi.advanceTimersByTimeAsync(0);
    connectors.remove.mockRejectedValueOnce(new Error('offline'));
    expect(await signIn.back()).toBeUndefined();
    expect(signIn.step.value).toBe('failed');
    expect(signIn.problem.value).toBe('offline');

    void signIn.start({ region: 'us' });
    await vi.advanceTimersByTimeAsync(0);
    expect(connectors.remove).toHaveBeenCalledTimes(2);
    expect(connectors.connect).toHaveBeenLastCalledWith({ region: 'us' });
  });

  it('is cancelling until the account is gone, however slow that is', async () => {
    const { connectors, signIn } = setup();
    const removal = Promise.withResolvers<void>();
    connectors.remove.mockReturnValueOnce(removal.promise);
    void signIn.start();
    await vi.advanceTimersByTimeAsync(0);
    const done = vi.fn();
    const cancelled = signIn.cancel().then(done);
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(signIn.step.value).toBe('cancelling');
    expect(done).not.toHaveBeenCalled();
    removal.resolve();
    await cancelled;
  });

  it.each(['cancel', 'leave'] as const)(
    'opens nothing on %s before the page is ready',
    async (end) => {
      const { connectors, browser, signIn } = setup();
      const asked = Promise.withResolvers<Awaited<ReturnType<typeof connectors.connect>>>();
      connectors.connect.mockReturnValueOnce(asked.promise);
      const result = signIn.start();
      await vi.advanceTimersByTimeAsync(0);
      const ended = signIn[end]();
      asked.resolve({ connector: connector('pending'), redirectUrl: URL });
      // Only once the account is gone may the page list the accounts again.
      await ended;
      expect(await result).toBeUndefined();
      expect(browser.open).not.toHaveBeenCalled();
      expect(connectors.remove).toHaveBeenCalledExactlyOnceWith(connector('pending').id);
    },
  );

  it('leaves the window and the account alone when the user goes to another page', async () => {
    const { connectors, browser, signIn } = setup();
    const result = signIn.start();
    await vi.advanceTimersByTimeAsync(0);
    await signIn.leave();
    await vi.advanceTimersByTimeAsync(POLL_MS);
    expect(await result).toBeUndefined();
    expect(browser.close).not.toHaveBeenCalled();
    expect(connectors.remove).not.toHaveBeenCalled();
  });
});

describe('the sign-in window', () => {
  it('is the app’s own where it has one, and hears when it is gone', async () => {
    const postMessage = vi.fn(async (_: string | null) => null);
    const openTab = vi.fn();
    const gone = vi.fn();
    const browser = signInWindow({ postMessage }, openTab);
    browser.open(URL, gone);
    await vi.waitFor(() => expect(gone).toHaveBeenCalledOnce());
    await browser.close();
    expect(postMessage.mock.calls).toEqual([[URL], [null]]);
    expect(openTab).not.toHaveBeenCalled();
  });

  it('falls back to a tab when the app can’t show it', async () => {
    const openTab = vi.fn();
    const gone = vi.fn();
    signInWindow({ postMessage: () => Promise.reject(new Error('no window')) }, openTab).open(
      URL,
      gone,
    );
    await vi.waitFor(() => expect(openTab).toHaveBeenCalledExactlyOnceWith(URL));
    expect(gone).not.toHaveBeenCalled();
  });
});
