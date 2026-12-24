/** Files attached to unsent messages. */
const inStore = pageStore('tippi-drafts', 'files');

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
