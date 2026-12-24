import {
  type AppPreferences,
  changePreferences,
  DEFAULT_APP_PREFERENCES,
  type UpdateAppPreferences,
} from '@tippi/protocol';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { computed, type Ref, readonly, ref } from 'vue';

// The composable uses Nuxt auto-imports and the engine; stand in for them. The engine keeps the
// preferences; the page keeps nothing, as when the Mac app opens it on a new port.
const states = new Map<string, Ref<unknown>>();
let kept: AppPreferences;
let failing: (change: UpdateAppPreferences) => boolean;
/** How long a read takes to come back; what it says is as the engine had it when asked. */
let readDelay = 0;
/** Every change asked for, saved yet or not. */
const asked: UpdateAppPreferences[] = [];
const sent: UpdateAppPreferences[] = [];
const toasts: { title: string }[] = [];
const engine = {
  preferences: {
    get: async (): Promise<AppPreferences> => {
      const answer = { ...kept };
      await new Promise((resolve) => setTimeout(resolve, readDelay));
      return answer;
    },
    update: async (change: UpdateAppPreferences) => {
      asked.push(change);
      // Each later change answers sooner, so only a queue keeps them in order.
      await new Promise((resolve) => setTimeout(resolve, 20 - sent.length * 5));
      if (failing(change)) throw new Error('engine stopped');
      sent.push(change);
      kept = changePreferences(kept, change);
      return kept;
    },
  },
};
const phone = { is: false };
const inPhone = new Map<string, string>();
const answers = new Map<string, string>();
vi.stubGlobal('localStorage', {
  getItem: (key: string) => inPhone.get(key) ?? null,
  setItem: (key: string, value: string) => void inPhone.set(key, value),
  removeItem: (key: string) => void inPhone.delete(key),
});
vi.stubGlobal('savedAnswers', {
  put: async (path: string, text: string) => void answers.set(path, text),
});
vi.stubGlobal('useState', (key: string, init: () => unknown) => {
  if (!states.has(key)) states.set(key, ref(init()));
  return states.get(key);
});
vi.stubGlobal('computed', computed);
vi.stubGlobal('readonly', readonly);
vi.stubGlobal('useTippi', () => engine);
vi.stubGlobal('useToast', () => ({ add: (toast: { title: string }) => toasts.push(toast) }));
vi.stubGlobal('errorMessage', (error: Error) => error.message);

/** Opening tippi: a new page, with nothing of its own. */
async function open() {
  states.clear();
  vi.resetModules();
  vi.stubGlobal('onPhone', phone.is);
  const { usePreferences } = await import('../app/composables/usePreferences.js');
  return usePreferences();
}

/** Opening tippi and reading what the engine kept, as it does before the first paint. */
async function launch() {
  const preferences = await open();
  await preferences.load();
  return preferences;
}

const settled = () => new Promise((resolve) => setTimeout(resolve, 100));

describe('preferences', () => {
  beforeEach(() => {
    kept = DEFAULT_APP_PREFERENCES;
    failing = () => false;
    readDelay = 0;
    asked.length = 0;
    sent.length = 0;
    toasts.length = 0;
    phone.is = false;
    inPhone.clear();
    answers.clear();
  });

  it('keeps on a phone what was typed while the computer was off, and sends it later', async () => {
    phone.is = true;
    failing = () => true;
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const draft = { text: 'Half a thought', filesId: null };
    (await launch()).remember({ drafts: { a: draft } });
    await settled();
    const again = await launch();
    expect(again.preferences.value.drafts).toEqual({ a: draft });
    failing = () => false;
    await again.flush();
    expect(kept.drafts).toEqual({ a: draft });
    expect(inPhone.size).toBe(0);
  });

  it('opens on a phone without a draft that was sent, though the computer is off', async () => {
    phone.is = true;
    kept = { ...kept, drafts: { a: { text: 'transfer 500', filesId: null } } };
    (await launch()).remember({ drafts: { a: null } });
    await settled();
    expect(JSON.parse(answers.get('/v1/preferences') ?? '').drafts).toEqual({});
  });

  it('keeps nothing on a computer', async () => {
    (await launch()).remember({ drafts: { a: { text: 'x', filesId: null } } });
    await settled();
    expect(inPhone.size + answers.size).toBe(0);
  });

  it('keeps the text size picked across a restart', async () => {
    const before = await launch();
    expect(before.textSize.value).toBe('compact');
    before.textSize.value = 'large';
    expect(before.textSize.value).toBe('large');
    await settled();

    const after = await launch();
    expect(after.textSize.value).toBe('large');
    expect(after.sendWith.value).toBe('enter');
  });

  it('keeps the theme and where the user left off across a restart', async () => {
    const before = await launch();
    before.theme.value = 'dark';
    before.remember({ tabs: { a: 1 }, drafts: { a: { text: 'Half a thought', filesId: null } } });
    before.remember({ paneWidth: 500 });
    await settled();

    const after = await launch();
    expect(after.preferences.value).toEqual({
      ...DEFAULT_APP_PREFERENCES,
      theme: 'dark',
      tabs: { a: 1 },
      drafts: { a: { text: 'Half a thought', filesId: null } },
      paneWidth: 500,
    });
  });

  it('keeps the saved tabs when one is opened before a slow engine has answered', async () => {
    kept = { ...DEFAULT_APP_PREFERENCES, tabs: { a: 1, b: 2 } };
    readDelay = 50;
    const preferences = await open();
    const loading = preferences.load();
    preferences.remember({ tabs: { c: 3 } });
    await loading;
    await settled();

    expect(preferences.preferences.value.tabs).toEqual({ a: 1, b: 2, c: 3 });
    expect(kept.tabs).toEqual({ a: 1, b: 2, c: 3 });
  });

  it('sends where the user left off as one change, with the latest of each', async () => {
    const draft = (text: string) => ({ drafts: { a: { text, filesId: null } } });
    const preferences = await launch();
    preferences.textSize.value = 'large';
    preferences.remember(draft('He'));
    preferences.remember({ tabs: { a: 1 } });
    preferences.remember(draft('Hey'));
    await settled();

    expect(asked).toHaveLength(2);
    expect(kept).toEqual({
      ...DEFAULT_APP_PREFERENCES,
      ...draft('Hey'),
      textSize: 'large',
      tabs: { a: 1 },
    });
  });

  it('sends what is waiting at once when the page is about to go', async () => {
    const preferences = await launch();
    preferences.textSize.value = 'large';
    preferences.remember({ paneWidth: 400 });
    // Text size is still on its way.
    await Promise.resolve();
    preferences.flush();
    expect(asked).toEqual([{ textSize: 'large' }, { paneWidth: 400 }]);
    await settled();
  });

  it('goes on quietly when where the user left off doesn’t save, and sends it with the next', async () => {
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const preferences = await launch();
    failing = () => true;
    preferences.remember({ tabs: { a: 1 }, paneWidth: 400 });
    await settled();
    expect(preferences.preferences.value.tabs).toEqual({ a: 1 });
    expect(toasts).toEqual([]);
    expect(warned).toHaveBeenCalledOnce();
    warned.mockRestore();

    // Reading again doesn't lose it either.
    await preferences.load();
    expect(preferences.preferences.value.tabs).toEqual({ a: 1 });
    failing = () => false;
    preferences.remember({ paneWidth: 500 });
    await settled();
    expect(kept).toEqual({ ...DEFAULT_APP_PREFERENCES, tabs: { a: 1 }, paneWidth: 500 });
  });

  it('sends each change alone, in the order it was made', async () => {
    const preferences = await launch();
    preferences.textSize.value = 'large';
    preferences.sendWith.value = 'meta-enter';
    preferences.textSize.value = 'default';
    await settled();

    expect(sent).toEqual([
      { textSize: 'large' },
      { sendWith: 'meta-enter' },
      { textSize: 'default' },
    ]);
    expect(kept).toEqual({
      ...DEFAULT_APP_PREFERENCES,
      textSize: 'default',
      sendWith: 'meta-enter',
    });
    expect(toasts).toEqual([]);
  });

  it('puts back only a change that didn’t save, and says so', async () => {
    const preferences = await launch();
    failing = (change) => change.textSize === 'large';
    preferences.textSize.value = 'large';
    preferences.sendWith.value = 'meta-enter';
    await settled();

    expect(toasts.map((toast) => toast.title)).toEqual(['That didn’t save']);
    expect(preferences.textSize.value).toBe('compact');
    expect(preferences.sendWith.value).toBe('meta-enter');
    expect(kept.sendWith).toBe('meta-enter');
  });

  it('keeps a later pick of the same choice when an earlier one didn’t save', async () => {
    const preferences = await launch();
    failing = (change) => change.textSize === 'large';
    preferences.textSize.value = 'large';
    preferences.textSize.value = 'default';
    await settled();

    expect(preferences.textSize.value).toBe('default');
    expect(kept.textSize).toBe('default');
  });

  it('shows what the engine kept after a failed change that later picks went past', async () => {
    const preferences = await launch();
    let calls = 0;
    failing = () => calls++ === 0;
    preferences.textSize.value = 'large';
    preferences.textSize.value = 'compact';
    preferences.textSize.value = 'large';
    await settled();

    expect(kept.textSize).toBe('large');
    expect(preferences.textSize.value).toBe('large');
  });

  it('goes back to what the engine kept, not a pick that never saved, when every change fails', async () => {
    const preferences = await launch();
    failing = () => true;
    preferences.textSize.value = 'large';
    preferences.textSize.value = 'default';
    await settled();

    expect(kept.textSize).toBe('compact');
    expect(preferences.textSize.value).toBe('compact');
  });

  it('keeps a choice picked while a slow engine was still answering', async () => {
    kept = { ...DEFAULT_APP_PREFERENCES, textSize: 'large', sendWith: 'meta-enter' };
    const preferences = await open();
    const loading = preferences.load();
    preferences.textSize.value = 'default';
    await loading;
    await settled();

    expect(preferences.textSize.value).toBe('default');
    expect(preferences.sendWith.value).toBe('meta-enter');
    expect(kept.textSize).toBe('default');
  });

  it('never overwrites the saved choices with the defaults when they couldn’t be read', async () => {
    kept = { ...DEFAULT_APP_PREFERENCES, textSize: 'large', sendWith: 'meta-enter' };
    const preferences = await open();
    preferences.newChatAgent.value = '01JH7Z4ZP8Q8M2G0Q3S6V9W1XY';
    await settled();

    expect(kept).toEqual({
      ...DEFAULT_APP_PREFERENCES,
      textSize: 'large',
      sendWith: 'meta-enter',
      newChatAgent: '01JH7Z4ZP8Q8M2G0Q3S6V9W1XY',
    });
  });

  it('shows what the engine kept when a change made while it was still answering fails', async () => {
    kept = { ...DEFAULT_APP_PREFERENCES, textSize: 'large' };
    readDelay = 50;
    const preferences = await open();
    const loading = preferences.load();
    failing = () => true;
    preferences.textSize.value = 'default';
    await loading;
    await settled();

    expect(preferences.textSize.value).toBe('large');
  });

  it('never goes back to what a slow read said after a later change saved', async () => {
    readDelay = 50;
    const preferences = await open();
    const loading = preferences.load();
    preferences.sendWith.value = 'meta-enter';
    await loading;
    expect(preferences.sendWith.value).toBe('meta-enter');

    failing = () => true;
    preferences.sendWith.value = 'enter';
    await settled();
    expect(kept.sendWith).toBe('meta-enter');
    expect(preferences.sendWith.value).toBe('meta-enter');
  });

  it('goes back to what the engine kept, not the defaults, when a change fails before any read', async () => {
    kept = { ...DEFAULT_APP_PREFERENCES, newChatAgent: '01JH7Z4ZP8Q8M2G0Q3S6V9W1XY' };
    const preferences = await open();
    failing = () => true;
    preferences.newChatAgent.value = 'last';
    await settled();

    expect(preferences.newChatAgent.value).toBe('01JH7Z4ZP8Q8M2G0Q3S6V9W1XY');
  });
});
