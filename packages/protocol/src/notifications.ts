import { z } from 'zod';
import { Id } from './ids.js';

/** What a notification is about. The user turns each type on or off; off is off on every channel. */
export const NotificationType = z.enum(['approval', 'error', 'finished']);
export type NotificationType = z.infer<typeof NotificationType>;

/** Time-sensitive notifications may break through Focus; the OS decides. */
export const NotificationUrgency = z.enum(['normal', 'time-sensitive']);
export type NotificationUrgency = z.infer<typeof NotificationUrgency>;

export const NotificationSettings = z.object({
  /** Notifications on this Mac. */
  desktop: z.boolean(),
  sound: z.boolean(),
  types: z.record(NotificationType, z.boolean()),
});
export type NotificationSettings = z.infer<typeof NotificationSettings>;

export const DEFAULT_NOTIFICATION_SETTINGS: NotificationSettings = {
  desktop: true,
  sound: false,
  types: { approval: true, error: true, finished: true },
};

/**
 * Lines the engine writes on stdout, after its ready line, for the Mac app that started it. IDs
 * are stable (`approval:<id>`, `task:<id>`), so a withdraw finds what an earlier notify posted.
 */
export const DesktopNotice = z.discriminatedUnion('event', [
  z.object({
    event: z.literal('notify'),
    id: z.string(),
    type: NotificationType,
    urgency: NotificationUrgency,
    sessionId: Id,
    /** The message or approval to scroll to when the notification is opened. */
    focusId: Id.nullable(),
    title: z.string(),
    body: z.string(),
    sound: z.boolean(),
  }),
  z.object({ event: z.literal('withdraw'), id: z.string() }),
]);
export type DesktopNotice = z.infer<typeof DesktopNotice>;
