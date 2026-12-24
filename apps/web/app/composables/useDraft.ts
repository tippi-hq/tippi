/**
 * Unsent messages, one per chat and one for a new chat, so switching chats, opening Settings or
 * reloading doesn't lose them (TP-270). The engine keeps the text with the app's preferences, so
 * it outlives a restart (TP-312). The attached files go in this page's IndexedDB, up to
 * FILES_KEPT_BYTES per draft, and last until tippi quits; files past that, until a reload.
 * A phone keeps more: what it attached may exist nowhere else, such as a photo taken for the chat.
 */
export const NEW_CHAT_DRAFT = 'new';
const FILES_KEPT_BYTES = (onPhone ? 200 : 25) * 1024 * 1024;
/** Typing is saved once it pauses this long, not on every key. */
const SAVE_DELAY_MS = 300;

interface Draft {
  text: string;
  files: File[];
  /** The agent picked for a new chat. */
  agentId?: string;
}

const EMPTY: Draft = { text: '', files: [] };

// Module state rather than useState: a chat deleted elsewhere discards its draft from an event
// handler, outside any component. Each draft is replaced whole, so the files in it stay raw.
const drafts = shallowReactive(new Map<string, Draft>());
/** Drafts changed since their text was last saved. */
const unsaved = new Set<string>();
/** Names each draft's set of attached files, so only its own are read back. */
const filesIds = new Map<string, string>();
/** Drafts with files that only this window has: too big to store, or their save failed. */
const filesOnlyHere = new Set<string>();
/** The read of each draft's stored files in flight; a draft discarded meanwhile drops its read. */
const reading = new Map<string, symbol>();
let saveTimer: ReturnType<typeof setTimeout> | undefined;

/** Saves every unsaved draft. */
function saveNow() {
  clearTimeout(saveTimer);
  if (unsaved.size === 0) return;
  const { preferences, remember } = usePreferences();
  for (const key of unsaved) {
    const { text, agentId } = drafts.get(key) ?? EMPTY;
    const filesId = filesIds.get(key) ?? null;
    if (text !== '' || filesId) remember({ drafts: { [key]: { text, agentId, filesId } } });
    else if (preferences.value.drafts[key]) remember({ drafts: { [key]: null } });
  }
  unsaved.clear();
}

function saveSoon(key: string) {
  unsaved.add(key);
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, SAVE_DELAY_MS);
}

// Once for the window: a reload, a closed window or, on iOS, going to the background inside the save
// delay still saves what was typed. iOS doesn't send pagehide to an app it suspends.
addEventListener('pagehide', () => {
  saveNow();
  void usePreferences().flush();
});
addEventListener('visibilitychange', saveNow);

/** The files that fit the budget, in the order they were attached. */
function filesToKeep(files: File[]): File[] {
  let total = 0;
  return files.filter((file) => {
    if (total + file.size > FILES_KEPT_BYTES) return false;
    total += file.size;
    return true;
  });
}

function saveFiles(key: string, files: File[]) {
  const kept = filesToKeep(files);
  if (kept.length < files.length) filesOnlyHere.add(key);
  else filesOnlyHere.delete(key);
  const id = crypto.randomUUID();
  if (files.length) filesIds.set(key, id);
  else filesIds.delete(key);
  saveDraftFiles(key, id, kept).catch((error: unknown) => {
    // The files are still attached in this window; only a restart would lose them.
    filesOnlyHere.add(key);
    console.warn('draft.files_save_failed', errorMessage(error));
  });
}

/** Shows a draft as it was last saved. */
function restore(key: string) {
  // An earlier visit's read, failed or not, is replaced by this visit's.
  reading.delete(key);
  const stored = usePreferences().preferences.value.drafts[key];
  if (!stored) {
    // Sent or emptied: files only this window had went with it.
    filesOnlyHere.delete(key);
    filesIds.delete(key);
    drafts.delete(key);
    return;
  }
  const { filesId, ...text } = stored;
  // Files this window couldn't store are only here, whatever was stored.
  const onlyHere = filesOnlyHere.has(key);
  const shown = onlyHere || filesId ? (drafts.get(key)?.files ?? []) : [];
  drafts.set(key, { ...text, files: shown });
  if (filesId) filesIds.set(key, filesId);
  else filesIds.delete(key);
  if (onlyHere || !filesId) return;
  const read = Symbol(key);
  reading.set(key, read);
  loadDraftFiles(key, filesId)
    .then((files) => {
      // Discarded meanwhile, or read again.
      if (reading.get(key) !== read) return;
      reading.delete(key);
      const latest = drafts.get(key);
      // Files attached, removed or failing to store while these were read win.
      if (!latest || latest.files !== shown || filesOnlyHere.has(key)) return;
      drafts.set(key, { ...latest, files });
      if (files.length === 0) filesIds.delete(key);
    })
    // Still marked as being read, so the draft keeps its files and the next visit tries again.
    .catch((error: unknown) => console.warn('draft.files_read_failed', errorMessage(error)));
}

/** Forgets a draft everywhere: once it's sent, or its chat is deleted. */
export function discardDraft(key: string) {
  drafts.delete(key);
  reading.delete(key);
  unsaved.add(key);
  saveFiles(key, []);
  saveNow();
}

/** Adds to a draft that may not be open, after what is in it. */
export async function addToDraft(key: string, text: string, files: File[]) {
  const stored = usePreferences().preferences.value.drafts[key];
  const kept = stored?.filesId ? await loadDraftFiles(key, stored.filesId) : [];
  const { filesId: _, ...saved } = stored ?? { text: '' };
  const current = drafts.get(key) ?? { ...saved, files: kept };
  const next = {
    ...current,
    text: [current.text, text].filter(Boolean).join('\n\n'),
    files: [...current.files, ...files],
  };
  drafts.set(key, next);
  if (next.files.length) saveFiles(key, next.files);
  unsaved.add(key);
  saveNow();
}

/** The draft for `key`, a chat's ID or NEW_CHAT_DRAFT, as fields to bind the message box to. */
export function useDraft(key: () => string) {
  watch(
    key,
    (next) => {
      saveNow();
      restore(next);
    },
    { immediate: true },
  );
  onScopeDispose(saveNow);

  function field<Name extends keyof Draft>(name: Name) {
    return computed({
      get: () => (drafts.get(key()) ?? EMPTY)[name],
      set: (value: Draft[Name]) => {
        const id = key();
        const current = drafts.get(id) ?? EMPTY;
        if (current[name] === value) return;
        const next = { ...current, [name]: value };
        drafts.set(id, next);
        if (name !== 'files') return saveSoon(id);
        saveFiles(id, next.files);
        // Which files a draft has is saved with its text, so save it straight away.
        unsaved.add(id);
        saveNow();
      },
    });
  }

  return { text: field('text'), files: field('files'), agentId: field('agentId') };
}
