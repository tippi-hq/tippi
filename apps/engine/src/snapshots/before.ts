import { log } from '../log.js';
import type { Snapshots } from './snapshots.js';

/**
 * Snapshot a workspace before a change, for undo. A failed snapshot doesn't stop the change; it
 * is logged. Returns what the agent should know: files over the size cap aren't covered.
 */
export async function snapshotBefore(
  snapshots: Snapshots,
  workspaceId: string,
  label: string,
): Promise<{ notCoveredByUndo?: string[] }> {
  try {
    const taken = await snapshots.take(workspaceId, label.slice(0, 200));
    return taken && taken.skipped.length > 0 ? { notCoveredByUndo: taken.skipped } : {};
  } catch (error) {
    log.warn('snapshots.take_failed', { workspaceId, error: String(error) });
    return {};
  }
}
