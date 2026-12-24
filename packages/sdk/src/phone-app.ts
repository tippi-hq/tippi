import { z } from 'zod';
import { newId } from './base64.js';

/** What the phone apps can do for the page, beside carrying requests to the engine. */
interface App {
  postMessage(text: string): void;
}

const Named = z.object({ type: z.string(), id: z.string().optional() });
/** An app that doesn't know a question says nothing. */
const ANSWERS_WITHIN_MS = 2000;
const asking = new Map<string, (answer: unknown) => void>();
const listeners = new Set<() => void>();

/** Takes what the app says that isn't about a request. */
export function hearApp(value: unknown): void {
  const message = Named.safeParse(value);
  if (!message.success) return;
  const { type, id } = message.data;
  if (id !== undefined) asking.get(id)?.(value);
  else if (type === 'shared') for (const listener of listeners) listener();
}

/**
 * Asks the app something. Undefined if it doesn't answer, or not in a way this page knows. With
 * `isPatient` it waits however long the user takes.
 */
function ask<Answer>(
  app: App,
  question: { type: string; [field: string]: unknown },
  answers: z.ZodType<Answer>,
  { isPatient = false } = {},
): Promise<Answer | undefined> {
  return new Promise((resolve) => {
    const id = newId();
    const end = (answer?: unknown) => {
      asking.delete(id);
      resolve(answers.safeParse(answer).data);
    };
    asking.set(id, end);
    app.postMessage(JSON.stringify({ ...question, id }));
    if (!isPatient) setTimeout(end, ANSWERS_WITHIN_MS);
  });
}

const Permission = z.enum(['granted', 'denied', 'undetermined']);
export type NotificationPermission = z.infer<typeof Permission>;
const Notifications = z.object({ type: z.literal('notifications'), permission: Permission });

/**
 * Asks about notifications: whether they are allowed, to ask the user, or to open the phone's own
 * settings for them.
 */
export async function askPhone(
  app: App,
  about: 'permission' | 'request' | 'settings',
): Promise<NotificationPermission | undefined> {
  const isPatient = about === 'request';
  const question = { type: 'notifications', ask: about };
  return (await ask(app, question, Notifications, { isPatient }))?.permission;
}

const PhoneFile = z.object({
  name: z.string(),
  type: z.string(),
  size: z.int().nonnegative(),
  /** Where the page can read it, once. None if the file is too large to send. */
  path: z.string().startsWith('/picked/').optional(),
});
export type PhoneFile = z.infer<typeof PhoneFile>;
const Picked = z.object({ type: z.literal('picked'), files: z.array(PhoneFile) });
const Shared = z.object({
  type: z.literal('shared'),
  /** What it is made of. The app keeps these until it hears that they are taken. */
  shares: z.array(z.string()),
  /** The app is still making something smaller, and says so when it is there. */
  waiting: z.boolean().optional(),
  files: z.array(PhoneFile),
  text: z.string(),
});
export type PhoneShare = Omit<z.infer<typeof Shared>, 'type'>;

export type PickFrom = 'photos' | 'camera' | 'files';

/** Has the user pick files. Photos and videos are shrunk, unless `original`. */
export async function pickOnPhone(
  app: App,
  from: PickFrom,
  original: boolean,
): Promise<PhoneFile[]> {
  const question = { type: 'pick', from, original };
  return (await ask(app, question, Picked, { isPatient: true }))?.files ?? [];
}

/** What other apps have shared with tippi. An app that knows nothing of files never answers. */
export function sharedOnPhone(app: App): Promise<PhoneShare | undefined> {
  return ask(app, { type: 'shared' }, Shared, { isPatient: true });
}

/** The user has put these in a chat, or doesn't want them after all, so the app can delete them. */
export function takenOnPhone(app: App, shares: string[]): void {
  app.postMessage(JSON.stringify({ type: 'taken', shares }));
}

/** Calls `listener` when there is something new to ask for with `sharedOnPhone`. Returns how to stop. */
export function onPhoneShare(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const FileStatus = z.enum(['done', 'cancelled', 'too-large', 'failed']);
export type PhoneFileStatus = z.infer<typeof FileStatus>;
const FileAnswer = z.object({ type: z.literal('file'), status: FileStatus });

/** Opens a file of the engine's with an app on the phone, or saves it there. */
export async function openOnPhone(
  app: App,
  how: 'open' | 'save',
  file: { path: string; name: string },
): Promise<PhoneFileStatus | undefined> {
  const question = { type: 'file', ask: how, ...file };
  return (await ask(app, question, FileAnswer, { isPatient: true }))?.status;
}
