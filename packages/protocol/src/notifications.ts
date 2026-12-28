import { z } from 'zod';
import { Id, Timestamp } from './ids.js';

/** What a notification is about. The user turns each type on or off, for the computer and for each phone. */
export const NotificationType = z.enum(['approval', 'error', 'finished', 'scheduled']);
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
  types: { approval: true, error: true, finished: true, scheduled: true },
};

/**
 * Lines the engine writes on stdout, after its ready line, for the Mac app that started it. IDs
 * are stable (`approval:<id>`, `question:<id>`, `task:<id>`, `chat:<id>`), so a withdraw finds what
 * an earlier notify posted, and another notify replaces it.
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
    /** Shown in the list only, without a banner: the chat has already alerted the user. */
    quiet: z.boolean(),
  }),
  z.object({ event: z.literal('withdraw'), id: z.string() }),
]);
export type DesktopNotice = z.infer<typeof DesktopNotice>;

/** What a phone wants to be told. Each phone has its own switches (APP-2). */
export const PhoneNotificationSettings = NotificationSettings.pick({ types: true });
export type PhoneNotificationSettings = z.infer<typeof PhoneNotificationSettings>;

/** The same, and whether the engine can wake that phone at all. */
export const PhoneNotifications = PhoneNotificationSettings.extend({ canWake: z.boolean() });
export type PhoneNotifications = z.infer<typeof PhoneNotifications>;

/** Lets the engine wake a phone, through tippi's relay. The phone makes it, and can end it. */
export const SetWakeKey = z.object({ key: z.string().regex(/^[A-Za-z0-9_-]{43}$/) });
export type SetWakeKey = z.infer<typeof SetWakeKey>;

export const PhoneNotice = z.object({
  id: z.string(),
  type: NotificationType,
  urgency: NotificationUrgency,
  sessionId: Id,
  /** The message or approval to scroll to when the notification is opened. */
  focusId: Id.nullable(),
  title: z.string(),
  body: z.string(),
  /** As on the computer. An engine from before it doesn't say. */
  quiet: z.boolean().default(false),
});
export type PhoneNotice = z.infer<typeof PhoneNotice>;

/** What a phone that was woken asks for: what to show, and what is over. */
export const PhoneNews = z.object({
  notices: z.array(PhoneNotice),
  withdrawn: z.array(z.string()),
});
export type PhoneNews = z.infer<typeof PhoneNews>;

const NoticeIds = z.array(z.string().max(100)).max(200);

/** The notices that a phone has shown, and those it has taken back. It hears of them until it says so. */
export const ToldNews = z.object({ shown: NoticeIds, withdrawn: NoticeIds });
export type ToldNews = z.infer<typeof ToldNews>;

/**
 * A line the engine writes on stdout for the Mac app: when to wake the Mac for the next scheduled
 * run (null for none), and whether a scheduled run is going now, so the Mac stays awake for it.
 */
export const PowerLine = z.object({
  event: z.literal('power'),
  wakeAt: Timestamp.nullable(),
  keepAwake: z.boolean(),
});
export type PowerLine = z.infer<typeof PowerLine>;
