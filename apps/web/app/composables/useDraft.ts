/**
 * Unsent messages, one per chat and one for a new chat, kept in this browser so switching chats,
 * opening Settings or reloading doesn't lose them (TP-270). The text goes in local storage; the
 * attached files go in IndexedDB, up to FILES_KEPT_BYTES per draft. Files past that are kept only
 * while the app is open.
 */
export const NEW_CHAT_DRAFT = 'new';
const FILES_KEPT_BYTES = 25 * 1024 * 1024;
const TEXT_PREFIX = 'tippi.draft.';
/** Typing is written to storage once it pauses this long, not on every key. */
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
/** Drafts changed since their text was last written, or whose last write failed. */
const unsaved = new Set<string>();
/** Drafts with files that only this window has: too big to store, or their save failed. */
const filesOnlyHere = new Set<string>();
/** The read of each draft's stored files in flight; a draft discarded meanwhile drops its read. */
const reading = new Map<string, symbol>();
let saveTimer: ReturnType<typeof setTimeout> | undefined;

/** What local storage holds of a draft: its text and agent, and whether it has files. */
function readText(key: string): { text: string; agentId?: string; hasFiles: boolean } | undefined {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(TEXT_PREFIX + key) ?? 'null');
    if (typeof stored !== 'object' || stored === null) return undefined;
    const { text, agentId, hasFiles } = stored as Record<string, unknown>;
    if (typeof text !== 'string') return undefined;
    return {
      text,
      agentId: typeof agentId === 'string' ? agentId : undefined,
      hasFiles: hasFiles === true,
    };
  } catch {
    // A damaged draft only means none comes back.
    return undefined;
  }
}

/**
 * Writes every unsaved draft's text. Files are read back only when it says there are some, so
 * files left in IndexedDB by a failed delete never return.
 */
function saveNow() {
  clearTimeout(saveTimer);
  for (const key of unsaved) {
    const draft = drafts.get(key) ?? EMPTY;
    // Stored files still being read are the draft's too, though not shown yet.
    const hasFiles = draft.files.length > 0 || reading.has(key);
    const entry = { text: draft.text, agentId: draft.agentId, hasFiles };
    try {
      if (draft.text === '' && !hasFiles) localStorage.removeItem(TEXT_PREFIX + key);
      else localStorage.setItem(TEXT_PREFIX + key, JSON.stringify(entry));
      unsaved.delete(key);
    } catch (error) {
      // Full storage loses only the copy for after a restart: the draft stays unsaved, so this
      // window keeps showing it rather than what was stored before.
      console.warn('draft.save_failed', errorMessage(error));
    }
  }
}

function saveSoon(key: string) {
  unsaved.add(key);
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, SAVE_DELAY_MS);
}

// Once for the window: a reload, a quit or, on iOS, going to the background inside the save delay
// still writes what was typed. iOS doesn't send pagehide to an app it suspends.
addEventListener('pagehide', saveNow);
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
  saveDraftFiles(key, kept).catch((error: unknown) => {
    // The files are still attached in this window; only a restart would lose them.
    filesOnlyHere.add(key);
    console.warn('draft.files_save_failed', errorMessage(error));
  });
}

/** Reads a draft from storage, so the latest save from any window wins. */
function restore(key: string) {
  // Not written yet: this window has the latest.
  if (unsaved.has(key)) return;
  // An earlier visit's read, failed or not, is replaced by this visit's.
  reading.delete(key);
  const stored = readText(key);
  if (!stored) {
    // Sent or emptied, maybe in another window: files only this window had went with it.
    filesOnlyHere.delete(key);
    drafts.delete(key);
    return;
  }
  const { hasFiles, ...text } = stored;
  // Files this window couldn't store are only here, whatever was stored.
  const onlyHere = filesOnlyHere.has(key);
  const shown = onlyHere || hasFiles ? (drafts.get(key)?.files ?? []) : [];
  drafts.set(key, { ...text, files: shown });
  if (onlyHere || !hasFiles) return;
  const read = Symbol(key);
  reading.set(key, read);
  loadDraftFiles(key)
    .then((files) => {
      // Discarded meanwhile, or read again.
      if (reading.get(key) !== read) return;
      reading.delete(key);
      const latest = drafts.get(key);
      // Files attached, removed or failing to store while these were read win.
      if (!latest || latest.files !== shown || filesOnlyHere.has(key)) return;
      drafts.set(key, { ...latest, files });
    })
    // Still marked as being read, so the draft keeps its files and the next visit tries again.
    .catch((error: unknown) => console.warn('draft.files_read_failed', errorMessage(error)));
}

/** Forgets a draft everywhere: once it's sent, or its chat is deleted. */
export function discardDraft(key: string) {
  drafts.delete(key);
  reading.delete(key);
  unsaved.add(key);
  saveNow();
  saveFiles(key, []);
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
        // Whether a draft has anything in it is in its stored text, so write it straight away.
        unsaved.add(id);
        saveNow();
      },
    });
  }

  return { text: field('text'), files: field('files'), agentId: field('agentId') };
}
