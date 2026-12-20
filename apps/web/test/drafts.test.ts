import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { computed, effectScope, onScopeDispose, ref, shallowReactive, watch } from 'vue';

// The composable uses Nuxt auto-imports, the browser's storage and IndexedDB; stand in for them.
const stored = new Map<string, string>();
const storedFiles = new Map<string, File[]>();
let storageFull = false;
let readFails = false;
const windowEvents = new Map<string, Array<() => void>>();
const fire = (type: string) => {
  for (const listener of windowEvents.get(type) ?? []) listener();
};
for (const [name, value] of Object.entries({ computed, onScopeDispose, shallowReactive, watch })) {
  vi.stubGlobal(name, value);
}
vi.stubGlobal('localStorage', {
  getItem: (key: string) => stored.get(key) ?? null,
  setItem: (key: string, value: string) => {
    if (storageFull) throw new Error('QuotaExceededError');
    stored.set(key, value);
  },
  removeItem: (key: string) => stored.delete(key),
});
vi.stubGlobal('addEventListener', (type: string, listener: () => void) =>
  windowEvents.set(type, [...(windowEvents.get(type) ?? []), listener]),
);
vi.stubGlobal('errorMessage', (error: unknown) => String(error));
vi.stubGlobal('loadDraftFiles', async (key: string) => {
  if (readFails) throw new Error('IndexedDB unavailable');
  return storedFiles.get(key) ?? [];
});
vi.stubGlobal('saveDraftFiles', async (key: string, files: File[]) => {
  if (files.length) storedFiles.set(key, files);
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
    stored.clear();
    storedFiles.clear();
    storageFull = false;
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
    expect(stored.size).toBe(0);
    vi.advanceTimersByTime(300);
    expect(JSON.parse(stored.get('tippi.draft.A') ?? '')).toEqual({ text: 'Hey', hasFiles: false });
  });

  it('writes typing straight away when the chat is left', () => {
    const chat = open('A');
    chat.text.value = 'Left quickly';
    chat.close();
    expect(JSON.parse(stored.get('tippi.draft.A') ?? '')).toEqual({
      text: 'Left quickly',
      hasFiles: false,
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
    expect(storedFiles.get('A')).toEqual([big, small]);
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
    expect(stored.has('tippi.draft.A')).toBe(false);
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
    storedFiles.set('A', [file('old.txt', 3)]);
    stored.set('tippi.draft.A', JSON.stringify({ text: 'old', hasFiles: true }));
    const chat = open('A');
    drafts.discardDraft('A');
    await settle();
    expect(chat.files.value).toEqual([]);
  });

  it('emptying the box removes the stored draft', () => {
    const chat = open('A');
    chat.text.value = 'Never mind';
    vi.advanceTimersByTime(300);
    chat.text.value = '';
    vi.advanceTimersByTime(300);
    expect(stored.has('tippi.draft.A')).toBe(false);
  });

  it('the latest save from any window wins when a chat is opened again', () => {
    open('A').text.value = 'from this window';
    vi.advanceTimersByTime(300);
    stored.set('tippi.draft.A', JSON.stringify({ text: 'from another window' }));
    expect(open('A').text.value).toBe('from another window');
  });

  it('writes typing still waiting when the page is reloaded or closed', () => {
    open('A').text.value = 'Reloaded at once';
    fire('pagehide');
    expect(JSON.parse(stored.get('tippi.draft.A') ?? '')).toEqual({
      text: 'Reloaded at once',
      hasFiles: false,
    });
  });

  it('writes typing still waiting when the app goes to the background', () => {
    open('A').text.value = 'Switched apps at once';
    fire('visibilitychange');
    expect(JSON.parse(stored.get('tippi.draft.A') ?? '').text).toBe('Switched apps at once');
  });

  it('a draft of only files keeps them though the box is emptied while they are read', async () => {
    storedFiles.set('A', [file('brief.pdf', 10)]);
    stored.set('tippi.draft.A', JSON.stringify({ text: '', hasFiles: true }));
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
    storedFiles.set('A', [file('brief.pdf', 10)]);
    stored.set('tippi.draft.A', JSON.stringify({ text: 'old', hasFiles: true }));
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

  it('keeps showing a draft that full storage couldn’t take, not an older stored one', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    stored.set('tippi.draft.A', JSON.stringify({ text: 'older' }));
    const chat = open('A');
    storageFull = true;
    chat.text.value = 'newer';
    chat.close();
    expect(open('A').text.value).toBe('newer');
  });

  it('files saved later in another window win when the chat is opened again', async () => {
    const chat = open('A');
    chat.text.value = 'Same chat, two windows';
    chat.files.value = [file('first.txt', 3)];
    chat.close();
    await settle();
    storedFiles.set('A', [file('second.txt', 3)]);
    const again = open('A');
    await settle();
    expect(again.files.value.map((each) => each.name)).toEqual(['second.txt']);
  });

  it('files read before a send don’t come back into the next message', async () => {
    storedFiles.set('A', [file('old.txt', 3)]);
    stored.set('tippi.draft.A', JSON.stringify({ text: 'old', hasFiles: true }));
    const chat = open('A');
    drafts.discardDraft('A');
    chat.text.value = 'The next message';
    await settle();
    expect(chat.files.value).toEqual([]);
  });

  it('files a failed delete left behind don’t come back with later typing', async () => {
    storedFiles.set('A', [file('already-sent.txt', 3)]);
    open('A').text.value = 'Typed after sending';
    vi.advanceTimersByTime(300);
    await reload();
    const back = open('A');
    await settle();
    expect(back.text.value).toBe('Typed after sending');
    expect(back.files.value).toEqual([]);
  });

  it('typing before stored files are read still keeps them for the next reload', async () => {
    storedFiles.set('A', [file('brief.pdf', 10)]);
    stored.set('tippi.draft.A', JSON.stringify({ text: 'old', hasFiles: true }));
    open('A').text.value = 'old, and more';
    vi.advanceTimersByTime(300);
    await settle();
    await reload();
    const back = open('A');
    await settle();
    expect(back.files.value.map((each) => each.name)).toEqual(['brief.pdf']);
  });

  it('a draft sent in another window, then started again there, shows its new files here', async () => {
    const chat = open('A');
    chat.files.value = [file('huge.mov', 30 * 1024 * 1024)];
    chat.close();
    stored.delete('tippi.draft.A');
    open('A').close();
    storedFiles.set('A', [file('small.txt', 3)]);
    stored.set('tippi.draft.A', JSON.stringify({ text: 'new', hasFiles: true }));
    const again = open('A');
    await settle();
    expect(again.files.value.map((each) => each.name)).toEqual(['small.txt']);
  });

  it('a damaged stored draft reads as none', () => {
    stored.set('tippi.draft.A', '{not json');
    stored.set('tippi.draft.B', JSON.stringify({ text: 7 }));
    expect(open('A').text.value).toBe('');
    expect(open('B').text.value).toBe('');
  });
});
