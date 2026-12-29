import { type NotificationType, type ServerEvent, type Task } from '@tippi/protocol';
import { z } from 'zod';

/** A notification to post, before names and text are looked up. */
export interface Draft {
  id: string;
  type: NotificationType;
  sessionId: string;
  agentId: string;
  /** The approval or reply to scroll to when the notification is opened. */
  focusId: string | undefined;
  /** Text known from the event alone. Without it, the body is read from the reply `focusId`. */
  body: string | undefined;
  /** The task of a routine update, which shares one notice with the chat's other unread ones. */
  updateOf?: string;
}

export type Step = { kind: 'notify'; draft: Draft } | { kind: 'withdraw'; id: string };

/** A chat task's input names its reply; its result, the message the reply ended in. */
const Reply = z.object({ replyId: z.string() });
/** A scheduled run's try that will be repeated says nothing: the next try may succeed. */
const Retrying = z.object({ retrying: z.literal(true) });
const Failure = z.object({ error: z.string() });
/** A chat reply that asks the user something ends its task, marked as a question. */
const Question = z.object({ question: z.literal(true) });
/** A scheduled run that found nothing to tell the user. */
const NothingNew = z.object({ nothingNew: z.literal(true) });

/** What a task that is done tells the user: that it needs them, a routine update, or nothing. */
export function doneType(task: Pick<Task, 'trigger' | 'result'>): NotificationType | undefined {
  if (Question.safeParse(task.result).success) return 'approval';
  if (task.trigger.kind !== 'schedule') return 'finished';
  return NothingNew.safeParse(task.result).success ? undefined : 'scheduled';
}

/** What an engine event means for notifications: post one, withdraw one, or nothing. */
export function stepsFor(event: ServerEvent): Step[] {
  if (event.type === 'approval') {
    const { approval } = event;
    const id = `approval:${approval.id}`;
    if (approval.status !== 'pending') return [{ kind: 'withdraw', id }];
    const draft: Draft = {
      id,
      type: 'approval',
      sessionId: approval.sessionId,
      agentId: approval.agentId,
      focusId: approval.id,
      body: approval.action.label,
    };
    return [{ kind: 'notify', draft }];
  }
  if (event.type === 'task') return taskSteps(event.task);
  return [];
}

/**
 * Tasks in a chat notify. A child's question or error stop does too, since its parent waits on
 * it unseen; a child's end reaches the user through its parent.
 */
function taskSteps(task: Task): Step[] {
  if (task.sessionId === null || task.agentId === null) return [];
  const question = `question:${task.id}`;
  const base = {
    sessionId: task.sessionId,
    agentId: task.agentId,
    focusId: (Reply.safeParse(task.result).data ?? Reply.safeParse(task.input).data)?.replyId,
  };
  if (task.state === 'waiting' && task.waitingFor?.kind === 'user') {
    const draft: Draft = {
      ...base,
      id: question,
      type: task.waitingFor.error ? 'error' : 'approval',
      body: task.waitingFor.question,
    };
    return [{ kind: 'notify', draft }];
  }
  const steps: Step[] = [{ kind: 'withdraw', id: question }];
  if (task.parentId !== null) return steps;
  const id = `task:${task.id}`;
  if (task.state === 'done') {
    const type = doneType(task);
    if (type === 'approval') {
      steps.push({ kind: 'notify', draft: { ...base, id, type, body: undefined } });
    } else if (type) {
      const update = { id: `chat:${task.sessionId}`, updateOf: task.id };
      steps.push({ kind: 'notify', draft: { ...base, ...update, type, body: undefined } });
    }
  } else if (task.state === 'failed' || task.state === 'expired') {
    if (Retrying.safeParse(task.result).success) return steps;
    const body =
      task.state === 'expired'
        ? 'Ran out of time.'
        : (Failure.safeParse(task.result).data?.error ?? 'Something went wrong.');
    steps.push({ kind: 'notify', draft: { ...base, id, type: 'error', body } });
  }
  return steps;
}

const EXCERPT_LENGTH = 100;

/** One line of at most `EXCERPT_LENGTH` characters, for a notification's body. */
export function excerpt(text: string): string {
  // Count code points, so an emoji is never cut in half into text the Mac app cannot decode; one
  // already cut upstream, as tool labels are, is replaced.
  const characters = Array.from(text.toWellFormed().replace(/\s+/g, ' ').trim());
  if (characters.length <= EXCERPT_LENGTH) return characters.join('');
  return `${characters
    .slice(0, EXCERPT_LENGTH - 1)
    .join('')
    .trimEnd()}…`;
}
