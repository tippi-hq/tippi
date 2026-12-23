import { setTimeout as sleep } from 'node:timers/promises';
import type { KeptAgents } from '../cli-agents/kept-agents.js';
import type { Db } from '../db/database.js';
import { transaction } from '../db/transaction.js';
import { log } from '../log.js';
import type { Artifacts } from '../projects/artifacts.js';
import type { ProjectFiles } from '../projects/files.js';
import { sessionPath } from '../projects/paths.js';
import type { JobStore } from '../schedules/job-store.js';
import type { Snapshots } from '../snapshots/snapshots.js';
import type { TaskRunner } from '../tasks/runner.js';
import type { ChatStore } from './chat-store.js';
import type { ChatService } from './chat-task.js';

/** Longer than a sandboxed command is given to exit once told to stop. */
export const STOP_WAIT_MS = 15_000;

export interface DeleteChatDeps {
  db: Db;
  chat: Pick<ChatStore, 'getSession' | 'deleteSession'>;
  chatService: Pick<ChatService, 'stopTasks'>;
  runner: Pick<TaskRunner, 'ended'>;
  jobs: Pick<JobStore, 'removeForSession'>;
  files: Pick<ProjectFiles, 'remove'>;
  artifacts: Pick<Artifacts, 'exclusive' | 'forget' | 'removeCopies'>;
  snapshots: Pick<Snapshots, 'forget'>;
  kept: Pick<KeptAgents, 'close'>;
}

/**
 * Delete a chat for good: its work is stopped, then the chat, its messages, approval requests and
 * scheduled jobs go, and last its folder, with its artifacts and snapshots. The agent's usage history stays. False if there is no
 * such chat.
 */
export async function deleteChat(
  deps: DeleteChatDeps,
  tenantId: string,
  sessionId: string,
): Promise<boolean> {
  // Stopped work has ended before going on, so nothing it does lands in what is deleted next;
  // work that ignores being stopped can't hold the delete up for good.
  const stop = async () => {
    const stopped = await deps.chatService.stopTasks(tenantId, sessionId);
    const ended = await Promise.race([
      deps.runner.ended(stopped).then(() => true),
      sleep(STOP_WAIT_MS, false, { ref: false }),
    ]);
    if (!ended) log.warn('chat.delete_stop_timed_out', { sessionId });
  };
  await stop();
  // A file being saved as an artifact lands first and goes with the rest, or finds no chat.
  const deleted = await deps.artifacts.exclusive(sessionId, () =>
    transaction(deps.db, async (tx) => {
      const session = await deps.chat.getSession(tenantId, sessionId, tx);
      if (!session) return undefined;
      await deps.jobs.removeForSession(tx, tenantId, sessionId);
      await deps.chat.deleteSession(tx, tenantId, sessionId);
      return { session, versions: await deps.artifacts.forget(tx, tenantId, sessionId) };
    }),
  );
  if (!deleted) return false;
  const { session, versions } = deleted;
  // Work started in the meantime committed before the delete could, as it holds the chat or its
  // job, so it is found now; nothing can start once they are gone.
  await stop();
  deps.kept.close(sessionId);
  try {
    await deps.files.remove(session.projectId, sessionPath(sessionId));
    await deps.artifacts.removeCopies(session.projectId, versions);
    await deps.snapshots.forget([sessionId]);
  } catch (error) {
    // The chat is already gone from every app: a folder left behind is reported, not the delete.
    log.error('chat.folder_remove_failed', error, {
      sessionId,
      projectId: session.projectId,
    });
  }
  return true;
}
