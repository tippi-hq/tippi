import { TippiApiError } from '@tippi/sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { computed, ref } from 'vue';
import {
  type ApiKeyFields,
  apiKeySource,
  startingModel,
} from '../app/composables/apiKeyProviders.js';
import { staysOpen } from '../app/composables/onPhone.js';
import {
  canSignInHere,
  offeredSubscriptions,
  signInView,
  useSignIn,
} from '../app/composables/useSignIn.js';

beforeEach(() => {
  vi.stubGlobal('onPhone', false);
  vi.stubGlobal('thisComputer', 'this Mac');
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

// It reads Nuxt's auto-imports as it loads.
vi.stubGlobal('pageStore', () => async () => undefined);
const { wasLost } = await import('../app/composables/savedAnswers.js');

describe('signing in on the first run', () => {
  it('names the account, not the tool behind it, while the Mac is set up', () => {
    const view = signInView('codex', { state: 'installing', progress: null });
    expect(view?.title).toBe('Setting up this Mac…');
    expect(view?.detail).toContain('ChatGPT');
    expect(view?.detail).not.toContain('Codex');
  });

  it('shows how far an install is, once that is known', () => {
    const progress = (value: number | null) =>
      signInView('codex', { state: 'installing', progress: value })?.progress;
    expect(progress(null)).toBeNull();
    expect(progress(0.424)).toBe(42);
  });

  it('offers what the engine can use, and without OpenCode when the engine is older', async () => {
    expect(await offeredSubscriptions({ subscriptions: async () => ['codex'] })).toEqual(['codex']);
    const fails = (status: number) => ({
      subscriptions: () => Promise.reject(new TippiApiError(status, 'No')),
    });
    expect(await offeredSubscriptions(fails(404))).toEqual(['claude-code', 'codex', 'antigravity']);
    await expect(offeredSubscriptions(fails(500))).rejects.toThrow('No');
  });

  it('offers the sign-in page again, and shows nothing once it ends', () => {
    const url = 'https://vendor.test/authorize';
    expect(signInView('antigravity', { state: 'signing-in', url })).toMatchObject({
      title: 'Sign in to Gemini in your browser',
      url,
    });
    expect(signInView('antigravity', { state: 'failed', error: 'x' })).toBeUndefined();
  });
});

describe('a sign-in with a code', () => {
  const url = 'https://vendor.test/device?user_code=TQRX-QBKH&client_id=cli';

  it('shows the code to compare with the browser’s, also on a phone', () => {
    const view = () => signInView('opencode', { state: 'signing-in', url });
    expect(view()).toMatchObject({ code: 'TQRX-QBKH', url });
    expect(view()?.detail).toContain('only if the page shows this same code');
    vi.stubGlobal('onPhone', true);
    expect(view()?.code).toBe('TQRX-QBKH');
  });

  it('asks to compare nothing where there is no code', () => {
    const plain = 'https://vendor.test/authorize?state=x';
    const view = signInView('codex', { state: 'signing-in', url: plain });
    expect(view?.code).toBeUndefined();
    expect(view?.detail).toBe('Come back here when you’re done.');
  });
});

describe('following a sign-in', () => {
  it('stops the sign-in when tippi can no longer follow it', async () => {
    vi.useFakeTimers();
    const cancelSignIn = vi.fn(async () => undefined);
    const models = {
      signIn: async () => ({ state: 'starting' }),
      signInStatus: async () => {
        throw new Error('The engine did not answer');
      },
      cancelSignIn,
    };
    vi.stubGlobal('ref', ref);
    vi.stubGlobal('computed', computed);
    vi.stubGlobal('useTippi', () => ({ models }));
    const { view, signIn } = useSignIn();

    const result = expect(signIn('codex')).rejects.toThrow('The engine did not answer');
    await vi.runAllTimersAsync();
    await result;
    expect(cancelSignIn).toHaveBeenCalledWith('codex');
    expect(view.value).toBeUndefined();
  });
});

describe('starting and ending a sign-in', () => {
  const using = (models: object) => {
    vi.useFakeTimers();
    vi.stubGlobal('ref', ref);
    vi.stubGlobal('computed', computed);
    vi.stubGlobal('useTippi', () => ({ models }));
    return useSignIn();
  };
  const url = 'https://openrouter.ai/auth?a=1';

  it('opens OpenRouter’s page as soon as the engine answers, while the click still counts', async () => {
    const open = vi.fn();
    vi.stubGlobal('window', { open });
    const { signIn, leave } = using({
      signIn: async () => ({ state: 'signing-in', url }),
      signInStatus: async () => ({ state: 'signing-in', url }),
    });
    const result = signIn('openrouter');
    await vi.advanceTimersByTimeAsync(0);
    expect(open).toHaveBeenCalledWith(url, '_blank', 'noopener');
    leave();
    await vi.runAllTimersAsync();
    await result;
  });

  it('shows nothing of the last sign-in while the next one starts', async () => {
    const signInOnce = vi
      .fn()
      .mockResolvedValueOnce({ state: 'signing-in', url: 'https://vendor.test/claude' })
      .mockReturnValueOnce(new Promise(() => undefined));
    const { signIn, cancel, view } = using({
      signIn: signInOnce,
      signInStatus: async () => ({ state: 'idle' }),
      cancelSignIn: async () => undefined,
    });
    signIn('claude-code');
    await vi.advanceTimersByTimeAsync(0);
    expect(view.value?.url).toBe('https://vendor.test/claude');
    await cancel();
    signIn('codex');
    expect(view.value).toMatchObject({ detail: 'Checking for ChatGPT.', progress: null });
    expect(view.value?.url).toBeUndefined();
  });

  it('ignores the answer to a sign-in the user has since swapped for another', async () => {
    const late = Promise.withResolvers<object>();
    const { signIn, cancel, view } = using({
      signIn: (kind: string) =>
        kind === 'claude-code' ? late.promise : new Promise(() => undefined),
      cancelSignIn: async () => undefined,
    });
    const first = signIn('claude-code');
    await cancel();
    signIn('codex');
    late.resolve({ state: 'signing-in', url: 'https://vendor.test/claude' });
    expect(await first).toBeUndefined();
    expect(view.value).toMatchObject({ detail: 'Checking for ChatGPT.' });
  });

  it('says nothing of an error that comes after the user left', async () => {
    const { signIn, leave } = using({
      signIn: async () => ({ state: 'starting' }),
      signInStatus: async () => {
        throw new Error('The engine did not answer');
      },
    });
    const result = signIn('codex');
    await vi.advanceTimersByTimeAsync(500);
    leave();
    const quiet = expect(result).resolves.toBeUndefined();
    await vi.runAllTimersAsync();
    await quiet;
  });
});

describe('leaving a screen while it signs in', () => {
  it('lets the sign-in go on, and finds it again when the user is back', async () => {
    vi.useFakeTimers();
    const cancelSignIn = vi.fn();
    const signInStatus = vi.fn(async (kind: string) => ({
      state: kind === 'antigravity' ? 'installing' : 'idle',
      progress: 0.5,
    }));
    const models = { signIn: async () => ({ state: 'starting' }), signInStatus, cancelSignIn };
    vi.stubGlobal('ref', ref);
    vi.stubGlobal('computed', computed);
    vi.stubGlobal('useTippi', () => ({ models }));

    const { signIn, leave, view } = useSignIn();
    const result = signIn('antigravity');
    await vi.advanceTimersByTimeAsync(1_500);
    expect(view.value?.progress).toBe(50);
    leave();
    await vi.runAllTimersAsync();
    expect(await result).toBeUndefined();
    expect(cancelSignIn).not.toHaveBeenCalled();

    expect(await useSignIn().running(['codex', 'antigravity'])).toBe('antigravity');
    expect(await useSignIn().running(['codex'])).toBeUndefined();

    // Left again before the answer came, the screen must not follow it.
    const gone = useSignIn();
    const found = gone.running(['antigravity']);
    gone.leave();
    expect(await found).toBeUndefined();
  });
});

describe('signing in from a phone', () => {
  beforeEach(() => {
    vi.stubGlobal('onPhone', true);
    vi.stubGlobal('thisComputer', 'your computer');
  });

  it('sends the user to the browser on their Mac, where the page opens', () => {
    const view = signInView('codex', { state: 'signing-in', url: 'https://vendor.test/authorize' });
    expect(view?.title).toBe('Sign in to ChatGPT in the browser on your computer');
    expect(view?.url).toBeUndefined();
  });

  it('offers no OpenRouter sign-in, as its page could not come back', () => {
    expect(canSignInHere('openrouter')).toBe(false);
    expect(canSignInHere('codex')).toBe(true);
    vi.stubGlobal('onPhone', false);
    expect(canSignInHere('openrouter')).toBe(true);
  });

  it('follows the sign-in on after losing the connection', async () => {
    vi.useFakeTimers();
    const cancelSignIn = vi.fn();
    const signInStatus = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('The connection was lost'))
      .mockResolvedValueOnce({ state: 'ready', sourceId: 'a' });
    const models = { signIn: async () => ({ state: 'starting' }), signInStatus, cancelSignIn };
    vi.stubGlobal('ref', ref);
    vi.stubGlobal('computed', computed);
    vi.stubGlobal('wasLost', wasLost);
    vi.stubGlobal('useTippi', () => ({ models }));

    const result = useSignIn().signIn('codex');
    await vi.runAllTimersAsync();
    expect(await result).toBe('a');
    expect(cancelSignIn).not.toHaveBeenCalled();
  });

  it('keeps onboarding open when it reconnects, and starts other screens over', () => {
    expect(staysOpen('/welcome')).toBe(true);
    expect(staysOpen('/chat/a')).toBe(true);
    expect(staysOpen('/settings/models')).toBe(false);
  });
});

describe('API keys for providers tippi knows', () => {
  const fields = (kind: ApiKeyFields['kind']): ApiKeyFields => ({
    kind,
    apiKey: 'sk-test-key',
    name: '',
    baseUrl: '',
  });

  it('fills in the name and address of a known endpoint', () => {
    expect(apiKeySource(fields('deepseek'))).toMatchObject({
      kind: 'openai-compatible',
      name: 'DeepSeek',
      baseUrl: 'https://api.deepseek.com',
      apiKey: 'sk-test-key',
    });
    expect(apiKeySource(fields('openai'))).toMatchObject({ kind: 'openai' });
  });

  it('asks for the key when there is none, as OpenCode Zen lists its models without one', () => {
    expect(() => apiKeySource({ ...fields('opencode'), apiKey: ' ' })).toThrow(
      'Paste your OpenCode Zen key',
    );
    const own = { ...fields('openai-compatible'), apiKey: '' };
    expect(apiKeySource(own)).toMatchObject({ apiKey: undefined });
  });

  it('starts agents on a chat model where the first one listed may not be', () => {
    const models = ['aion-labs/aion-2.0', 'openrouter/auto'].map((id) => ({ id, name: id }));
    const openRouter = { baseUrl: 'https://openrouter.ai/api/v1' };
    expect(startingModel(openRouter, models)?.id).toBe('openrouter/auto');
    expect(startingModel(openRouter, models.slice(0, 1))?.id).toBe('aion-labs/aion-2.0');
    const zen = ['claude-fable-5-2', 'deepseek-v4.1-flash'].map((id) => ({ id, name: id }));
    expect(startingModel(apiKeySource(fields('opencode')), zen)?.id).toBe('deepseek-v4.1-flash');
    expect(startingModel({ baseUrl: null }, models)?.id).toBe('aion-labs/aion-2.0');
    expect(startingModel({ baseUrl: null }, [])).toBeUndefined();
  });
});
