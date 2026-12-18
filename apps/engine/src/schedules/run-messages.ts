import type { RunPart } from '@tippi/protocol';
import type { ChatStore } from '../chat/chat-store.js';
import type { Tx } from '../db/transaction.js';
import type { StoredJob } from './job-store.js';

/** When a run was due and why it started, as its header in the chat shows. */
export interface RunStart {
  dueAt: number;
  late: boolean;
  manual: boolean;
  nextRunAt: number | null;
}

/** A run's first try, as a message of its own in the job's chat. */
export interface RunMessage {
  id: string;
  taskId: string | null;
  attempts: number;
  run: RunStart & { startedAt: number | null; error: string | null };
  skipped?: RunPart['skipped'];
}

/** Post a run's message. One with no task did not start, so it is complete straight away. */
export async function postRun(
  chat: ChatStore,
  tx: Tx,
  job: StoredJob,
  { id, taskId, attempts, run, skipped = null }: RunMessage,
): Promise<void> {
  const part: RunPart = {
    type: 'run',
    jobId: job.id,
    name: job.name,
    manual: run.manual,
    dueAt: run.dueAt,
    startedAt: run.startedAt,
    finishedAt: run.startedAt === null ? run.dueAt : null,
    late: run.late,
    skipped,
    attempt: 1,
    attempts,
    retryAt: null,
    error: run.error,
    nextRunAt: run.nextRunAt,
  };
  await chat.insertMessage(tx, {
    id,
    tenantId: job.tenantId,
    sessionId: job.sessionId,
    author: 'agent',
    agentId: job.agentId,
    taskId,
    replyTo: null,
    content: '',
    attachments: [],
    status: taskId ? 'streaming' : 'complete',
    parts: [part],
    // A run under way is empty until it ends, and ending is what makes the chat unread.
    quiet: taskId !== null,
  });
}

/** Change the header of a run's message, as its tries go on. */
export async function updateRunPart(
  chat: ChatStore,
  tx: Tx,
  tenantId: string,
  messageId: string,
  change: Partial<RunPart>,
): Promise<void> {
  const message = await chat.getMessage(tenantId, messageId, tx);
  if (!message) return;
  const parts = message.parts.map((part) =>
    part.type === 'run' ? { ...part, ...change, type: 'run' as const } : part,
  );
  await chat.updateMessage(tx, tenantId, messageId, { parts });
}
