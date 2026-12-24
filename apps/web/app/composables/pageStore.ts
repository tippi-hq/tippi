/** A store of this page's own in IndexedDB, since local storage holds only strings. */
export function pageStore(name: string, store: string) {
  let database: Promise<IDBDatabase> | undefined;

  function open(): Promise<IDBDatabase> {
    database ??= new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open(name, 1);
      request.onupgradeneeded = () => request.result.createObjectStore(store);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    }).catch((error: unknown) => {
      // Opening again later may work.
      database = undefined;
      throw error;
    });
    return database;
  }

  return async function inStore(
    mode: IDBTransactionMode,
    run: (store: IDBObjectStore) => IDBRequest,
  ): Promise<unknown> {
    let transaction: IDBTransaction;
    try {
      transaction = (await open()).transaction(store, mode);
    } catch (error) {
      // WebKit closes the connection while the app is suspended; open a new one, once.
      if (!(error instanceof DOMException && error.name === 'InvalidStateError')) throw error;
      database = undefined;
      transaction = (await open()).transaction(store, mode);
    }
    return new Promise((resolve, reject) => {
      const request = run(transaction.objectStore(store));
      // Settled by the transaction, not the request: a write that runs out of space fails only
      // when the transaction commits.
      transaction.oncomplete = () => resolve(request.result);
      transaction.onabort = () => reject(transaction.error ?? request.error);
    });
  };
}
