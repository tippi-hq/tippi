import { log } from '../log.js';
import { type Snapshots, TooBigToKeep } from './snapshots.js';

/**
 * Snapshot a project's shared files, the chat's own folder and the folders the project added,
 * before a change, for undo. With `store`, only that store. A failed snapshot doesn't stop the
 * change; it is logged. Returns what the agent should know: files over the size cap aren't covered.
 */
export async function snapshotBefore(
  snapshots: Snapshots,
  { projectId, sessionId }: { projectId: string; sessionId: string | null },
  label: string,
  store?: string,
): Promise<{ notCoveredByUndo?: string[] }> {
  try {
    const skipped = store
      ? ((await snapshots.take(store, label.slice(0, 200)))?.skipped ?? [])
      : await snapshots.takeProject(projectId, sessionId, label.slice(0, 200));
    return skipped.length > 0 ? { notCoveredByUndo: skipped } : {};
  } catch (error) {
    if (error instanceof TooBigToKeep) return { notCoveredByUndo: [error.folder] };
    log.warn('snapshots.take_failed', { projectId, error: String(error) });
    return {};
  }
}
