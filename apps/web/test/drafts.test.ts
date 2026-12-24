import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { computed, effectScope, onScopeDispose, ref, shallowReactive, watch } from 'vue';
import { fakePreferences } from './fake-preferences.js';

// The composable uses Nuxt auto-imports, the kept preferences and IndexedDB; stand in for them.
let kept = fakePreferences();
/** The text kept of a draft, as the engine has it. */
const stored = (key: string) => kept.preferences.value.drafts[key];
const store = (key: string, text: string, filesId: string | null = null) =>
  kept.remember({ drafts: { [key]: { text, filesId } } });
/** Puts files in this page's store, as the draft's own when it has the same ID. */
const storeFiles = (key: string, id: string, files: File[]) => storedFiles.set(key, { id, files });
const storedFiles = new Map<string, { id: string; files: File[] }>();
let readFails = false;
const windowEvents = new Map<string, Array<() => void>>();
const fire = (type: string) => {
  for (const listener of windowEvents.get(type) ?? []) listener();
};
for (const [name, value] of Object.entries({ computed, onScopeDispose, shallowReactive, watch })) {
  vi.stubGlobal(name, value);
}
vi.stubGlobal('usePreferences', () => kept);
vi.stubGlobal('onPhone', false);
vi.stubGlobal('addEventListener', (type: string, listener: () => void) =>
  windowEvents.set(type, [...(windowEvents.get(type) ?? []), listener]),
);
vi.stubGlobal('errorMessage', (error: unknown) => String(error));
vi.stubGlobal('loadDraftFiles', async (key: string, id: string) => {
  if (readFails) throw new Error('IndexedDB unavailable');
  const stored = storedFiles.get(key);
  return stored?.id === id ? stored.files : [];
});
vi.stubGlobal('saveDraftFiles', async (key: string, id: string, files: File[]) => {
  if (files.length) storedFiles.set(key, { id, files });
  else storedFiles.delete(key);
});

type DraftModule = typeof import('../app/composables/useDraft.js');
let drafts: DraftModule;

/** Opens a draft as a page would, until `close` leaves the page. */
function open(key: string | (() => string)) {
  const scope = effectScope();
  const draft = scope.run(() => drafts.useDraft(typeof key === 'string' ? () => key : key));
  if (!draft) throw new Error('The scope did not run');
  return { ...draft, close: () => scope.stop() };
}

/** A fresh window, as after a reload: nothing in memory, only what was stored. */
async function reload() {
  vi.resetModules();
  drafts = await import('../app/composables/useDraft.js');
}

const file = (name: string, size: number) => new File([new Uint8Array(size)], name);
const settle = () => new Promise((resolve) => setImmediate(resolve));

describe('drafts', () => {
  beforeEach(async () => {
    kept = fakePreferences();
    storedFiles.clear();
    readFails = false;
    windowEvents.clear();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await reload();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps what was typed and attached when the chat is left and opened again', () => {
    const chat = open('A');
    chat.text.value = 'Half a thought';
    chat.files.value = [file('notes.txt', 3)];
    chat.close();
    const again = open('A');
    expect(again.text.value).toBe('Half a thought');
    expect(again.files.value.map((each) => each.name)).toEqual(['notes.txt']);
  });

  it('keeps a draft for each chat, and one for a new chat with its agent', () => {
    const a = open('A');
    a.text.value = 'for A';
    a.close();
    const fresh = open(drafts.NEW_CHAT_DRAFT);
    fresh.text.value = 'for a new chat';
    fresh.agentId.value = 'max';
    fresh.close();
    expect(open('B').text.value).toBe('');
    expect(open('A').text.value).toBe('for A');
    const back = open(drafts.NEW_CHAT_DRAFT);
    expect([back.text.value, back.agentId.value]).toEqual(['for a new chat', 'max']);
  });

  it('follows a page that moves to another chat', () => {
    const key = ref('A');
    const page = open(() => key.value);
    page.text.value = 'for A';
    key.value = 'B';
    expect(page.text.value).toBe('');
    page.text.value = 'for B';
    key.value = 'A';
    expect(page.text.value).toBe('for A');
  });

  it('writes typing once it pauses, not on every key', () => {
    const chat = open('A');
    for (const text of ['H', 'He', 'Hey']) chat.text.value = text;
    expect(stored('A')).toBeUndefined();
    vi.advanceTimersByTime(300);
    expect(stored('A')).toEqual({ text: 'Hey', filesId: null });
  });

  it('writes typing straight away when the chat is left', () => {
    const chat = open('A');
    chat.text.value = 'Left quickly';
    chat.close();
    expect(stored('A')).toEqual({
      text: 'Left quickly',
      filesId: null,
    });
  });

  it('brings text, agent and files back after a reload', async () => {
    const fresh = open(drafts.NEW_CHAT_DRAFT);
    fresh.text.value = 'Plan the launch';
    fresh.agentId.value = 'max';
    fresh.files.value = [file('brief.pdf', 10)];
    fresh.close();
    await settle();
    await reload();
    const back = open(drafts.NEW_CHAT_DRAFT);
    expect([back.text.value, back.agentId.value]).toEqual(['Plan the launch', 'max']);
    await settle();
    expect(back.files.value.map((each) => each.name)).toEqual(['brief.pdf']);
  });

  it('stores files up to 25 MB a draft; the rest stay only while the app is open', async () => {
    const chat = open('A');
    const big = file('video.mov', 20 * 1024 * 1024);
    const tooBig = file('raw.mov', 10 * 1024 * 1024);
    const small = file('notes.txt', 3);
    chat.files.value = [big, tooBig, small];
    await settle();
    expect(storedFiles.get('A')?.files).toEqual([big, small]);
    chat.close();
    expect(open('A').files.value).toEqual([big, tooBig, small]);
  });

  it('keeps a draft of only files, even ones too big to store, until the app closes', async () => {
    const chat = open('A');
    chat.files.value = [file('huge.mov', 30 * 1024 * 1024)];
    chat.close();
    await settle();
    expect(open('A').files.value.map((each) => each.name)).toEqual(['huge.mov']);
    await reload();
    const back = open('A');
    await settle();
    expect(back.files.value).toEqual([]);
  });

  it('forgets a draft once it is sent or its chat deleted, everywhere it was kept', async () => {
    const chat = open('A');
    chat.text.value = 'Sent soon';
    chat.files.value = [file('notes.txt', 3)];
    drafts.discardDraft('A');
    await settle();
    expect([chat.text.value, chat.files.value]).toEqual(['', []]);
    expect(stored('A')).toBeUndefined();
    expect(storedFiles.has('A')).toBe(false);
  });

  it('a send finishing after the user moved on leaves the other chat’s draft alone', () => {
    const key = ref('A');
    const page = open(() => key.value);
    page.text.value = 'for A';
    key.value = 'B';
    page.text.value = 'for B';
    drafts.discardDraft('A');
    expect(page.text.value).toBe('for B');
  });

  it('files read after the draft was sent are not brought back', async () => {
    storeFiles('A', 'set', [file('old.txt', 3)]);
    store('A', 'old', 'set');
    const chat = open('A');
    drafts.discardDraft('A');
    await settle();
    expect(chat.files.value).toEqual([]);
  });

  it('takes more text and files after what a draft has, though its chat isn’t open', async () => {
    storeFiles('A', 'set', [file('old.txt', 3)]);
    store('A', 'old', 'set');
    await drafts.addToDraft('A', 'new', [file('new.txt', 3)]);
    await drafts.addToDraft('B', 'only', []);
    await settle();
    await reload();
    const chat = open('A');
    await settle();
    expect(chat.text.value).toBe('old\n\nnew');
    expect(chat.files.value.map((each) => each.name)).toEqual(['old.txt', 'new.txt']);
    expect(open('B').text.value).toBe('only');
  });

  it('emptying the box removes the stored draft', () => {
    const chat = open('A');
    chat.text.value = 'Never mind';
    vi.advanceTimersByTime(300);
    chat.text.value = '';
    vi.advanceTimersByTime(300);
    expect(stored('A')).toBeUndefined();
  });

  it('writes typing still waiting when the page is reloaded or closed', () => {
    open('A').text.value = 'Reloaded at once';
    fire('pagehide');
    expect(stored('A')).toEqual({
      text: 'Reloaded at once',
      filesId: null,
    });
  });

  it('writes typing still waiting when the app goes to the background', () => {
    open('A').text.value = 'Switched apps at once';
    fire('visibilitychange');
    expect(stored('A')?.text).toBe('Switched apps at once');
  });

  it('a draft of only files keeps them though the box is emptied while they are read', async () => {
    storeFiles('A', 'set', [file('brief.pdf', 10)]);
    store('A', '', 'set');
    const chat = open('A');
    chat.text.value = 'x';
    chat.text.value = '';
    vi.advanceTimersByTime(300);
    await settle();
    await reload();
    const back = open('A');
    await settle();
    expect(back.files.value.map((each) => each.name)).toEqual(['brief.pdf']);
  });

  it('files that couldn’t be read are tried again next time, not forgotten', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    storeFiles('A', 'set', [file('brief.pdf', 10)]);
    store('A', 'old', 'set');
    readFails = true;
    const chat = open('A');
    await settle();
    chat.text.value = 'old, and more';
    chat.close();
    readFails = false;
    const again = open('A');
    await settle();
    expect(again.files.value.map((each) => each.name)).toEqual(['brief.pdf']);
  });

  it('files read before a send don’t come back into the next message', async () => {
    storeFiles('A', 'set', [file('old.txt', 3)]);
    store('A', 'old', 'set');
    const chat = open('A');
    drafts.discardDraft('A');
    chat.text.value = 'The next message';
    await settle();
    expect(chat.files.value).toEqual([]);
  });

  it('files a failed delete left behind don’t come back with later typing', async () => {
    storeFiles('A', 'set', [file('already-sent.txt', 3)]);
    open('A').text.value = 'Typed after sending';
    vi.advanceTimersByTime(300);
    await reload();
    const back = open('A');
    await settle();
    expect(back.text.value).toBe('Typed after sending');
    expect(back.files.value).toEqual([]);
  });

  it('typing before stored files are read still keeps them for the next reload', async () => {
    storeFiles('A', 'set', [file('brief.pdf', 10)]);
    store('A', 'old', 'set');
    open('A').text.value = 'old, and more';
    vi.advanceTimersByTime(300);
    await settle();
    await reload();
    const back = open('A');
    await settle();
    expect(back.files.value.map((each) => each.name)).toEqual(['brief.pdf']);
  });

  it('files left on this port by an earlier launch are not the draft’s', async () => {
    storeFiles('A', 'sent-long-ago', [file('old.pdf', 3)]);
    store('A', 'New words', 'set');
    const chat = open('A');
    await settle();
    expect([chat.text.value, chat.files.value]).toEqual(['New words', []]);
  });
});
