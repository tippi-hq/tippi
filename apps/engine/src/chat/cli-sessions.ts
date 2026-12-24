import { type Message, TaskState } from '@tippi/protocol';
import { z } from 'zod';
import type { Db } from '../db/database.js';
import { parseJson } from '../db/json.js';
import { readJournal } from '../tasks/journal.js';
import { recordedStep } from '../tasks/stage-context.js';
import type { StoredTask } from '../tasks/task-store.js';
import type { ChatStore } from './chat-store.js';
import { CLI_REPLY, CLI_RESUMED, type CliSession, Reply } from './cli-reply.js';
import { ChatInput, replyMessageIds } from './reply-messages.js';

/**
 * The CLI session the chat's last reply left, and the messages it hasn't seen since, so a CLI
 * agent carries on with its own history, tool results included (TP-260). None when the last reply
 * came from another model or agent, answered this same message (a retry), resumed the session and never
 * finished, or when another reply is still being written, which may be using that session.
 */
export async function priorCliSession(
  deps: { db: Db; chat: Pick<ChatStore, 'history'> },
  task: StoredTask,
  message: Message,
): Promise<{ session: CliSession; since: Message[] } | undefined> {
  if (!task.sessionId) return undefined;
  const others = await deps.db.kysely
    .selectFrom('tasks')
    .select(['id', 'agent_id', 'state', 'stage', 'input'])
    .where('tenant_id', '=', task.tenantId)
    .where('session_id', '=', task.sessionId)
    .where('kind', '=', task.kind)
    .where('id', '!=', task.id)
    .orderBy('id', 'desc')
    .execute();
  const writing = others.some(
    (other) =>
      ['created', 'running'].includes(TaskState.parse(other.state)) &&
      (other.stage === 'frame' || other.stage === 'work'),
  );
  if (writing) return undefined;
  for (const other of others) {
    const input = parseJson(ChatInput, other.input, 'tasks.input');
    if (input.messageId >= message.id) return undefined;
    const journal = await readJournal(deps.db, task.tenantId, other.id);
    const reply = recordedStep(journal, 'work', CLI_REPLY, Reply);
    if (!reply) {
      // A run that resumed the session and stopped or failed left in it what the chat doesn't show.
      if (recordedStep(journal, 'work', CLI_RESUMED, z.string()) !== undefined) return undefined;
      // The agent loop wrote it: there is no CLI session to carry on.
      if (recordedStep(journal, 'work', 'turn:0', z.unknown()) !== undefined) return undefined;
      continue;
    }
    // Another agent's session has its instructions, and what it did, as this one's own.
    if (!reply.session || other.agent_id !== task.agentId) return undefined;
    const written = new Set(replyMessageIds(journal, input.replyId));
    const history = await deps.chat.history(task.tenantId, message.sessionId, message.id);
    const seen = input.assignedIn ?? input.messageId;
    const since = history.filter((each) => each.id > seen && !written.has(each.id));
    return { session: reply.session, since: [...since, message] };
  }
  return undefined;
}
