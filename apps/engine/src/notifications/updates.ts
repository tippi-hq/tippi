import { type NotificationType, Trigger } from '@tippi/protocol';
import { z } from 'zod';
import type { Db } from '../db/database.js';
import { parseJson } from '../db/json.js';
import { doneType, excerpt } from './notices.js';

/** A routine update the user hasn't seen: a task that is done, and what it said. */
export interface Update {
  taskId: string;
  type: NotificationType;
  /** The message to scroll to when the notification is opened. */
  messageId: string;
  text: string;
  at: number;
}

const Reply = z.object({ replyId: z.string() });
/** How many updates before the latest are quoted; the rest are only counted. */
const EARLIER = 2;

/** The chat's routine updates since the user last saw it, in the order they came. */
export async function unreadUpdates(
  db: Db,
  tenantId: string,
  sessionId: string,
): Promise<Update[]> {
  const rows = await db.kysely
    .selectFrom('messages')
    .innerJoin('sessions', 'sessions.id', 'messages.session_id')
    .innerJoin('tasks', 'tasks.id', 'messages.task_id')
    .select(['messages.id', 'messages.content', 'messages.task_id as taskId'])
    .select(['tasks.trigger', 'tasks.result', 'tasks.updated_at as at'])
    .where('messages.tenant_id', '=', tenantId)
    .where('messages.session_id', '=', sessionId)
    .where('messages.author', '=', 'agent')
    .where('messages.status', '=', 'complete')
    .whereRef('messages.news_at', '>', 'sessions.seen_at')
    .where('tasks.state', '=', 'done')
    .where('tasks.parent_id', 'is', null)
    .orderBy('tasks.updated_at')
    .orderBy('tasks.id')
    .orderBy('messages.id')
    .execute();
  const updates = new Map<string, Update>();
  for (const { id, content, taskId, trigger, result: saved, at } of rows) {
    if (taskId === null) continue;
    const result = saved === null ? null : parseJson(z.unknown(), saved, 'tasks.result');
    const type = doneType({ trigger: parseJson(Trigger, trigger, 'tasks.trigger'), result });
    if (!type || type === 'approval') continue;
    // A reply split at approvals has several messages: the one it ended in says how it went.
    if (updates.has(taskId) && Reply.safeParse(result).data?.replyId !== id) continue;
    updates.set(taskId, { taskId, type, messageId: id, text: content, at: Number(at) });
  }
  return [...updates.values()];
}

/** Several updates as a notification's body: how many, the latest, and some from before it. */
export function summary(updates: readonly Update[], fallback: string, now: number): string {
  const [latest, ...earlier] = updates.toReversed();
  const headline = ({ text }: Update) => excerpt(text.trim().split('\n', 1)[0] ?? '') || fallback;
  return [
    `${updates.length} new updates`,
    ...(latest ? [`Latest: ${headline(latest)}`] : []),
    ...earlier
      .slice(0, EARLIER)
      .map((update) => `Earlier: ${headline(update)} (${timeOf(update.at, now)})`),
  ].join('\n');
}

/** The time of day, with the weekday unless it was today. */
function timeOf(at: number, now: number): string {
  const date = new Date(at);
  const isToday = date.toDateString() === new Date(now).toDateString();
  return date.toLocaleTimeString([], {
    hour: 'numeric',
    minute: '2-digit',
    ...(!isToday && { weekday: 'short' }),
  });
}
