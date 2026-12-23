/** Files attached to unsent messages, kept in IndexedDB: local storage holds only strings. */
const DATABASE = 'tippi-drafts';
const STORE = 'files';

let database: Promise<IDBDatabase> | undefined;

function openDatabase(): Promise<IDBDatabase> {
  database ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  }).catch((error: unknown) => {
    // Opening again later may work.
    database = undefined;
    throw error;
  });
  return database;
}

async function inStore(
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest,
): Promise<unknown> {
  let transaction: IDBTransaction;
  try {
    transaction = (await openDatabase()).transaction(STORE, mode);
  } catch (error) {
    // WebKit closes the connection while the app is suspended; open a new one, once.
    if (!(error instanceof DOMException && error.name === 'InvalidStateError')) throw error;
    database = undefined;
    transaction = (await openDatabase()).transaction(STORE, mode);
  }
  return new Promise((resolve, reject) => {
    const request = run(transaction.objectStore(STORE));
    // Settled by the transaction, not the request: a write that runs out of space fails only
    // when the transaction commits.
    transaction.oncomplete = () => resolve(request.result);
    transaction.onabort = () => reject(transaction.error ?? request.error);
  });
}

/**
 * A draft's stored files. Any but the set `id` names read as none: launched on a port it had
 * before, the page finds what a draft long sent left there.
 */
export async function loadDraftFiles(key: string, id: string): Promise<File[]> {
  const stored = await inStore('readonly', (store) => store.get(key));
  if (typeof stored !== 'object' || stored === null) return [];
  const { id: storedId, files } = stored as Record<string, unknown>;
  if (storedId !== id || !Array.isArray(files)) return [];
  return files.every((file) => file instanceof File) ? files : [];
}

/** Stores a draft's files in place of the last ones; none deletes them. */
export async function saveDraftFiles(key: string, id: string, files: File[]): Promise<void> {
  await inStore('readwrite', (store) =>
    files.length ? store.put({ id, files }, key) : store.delete(key),
  );
}
