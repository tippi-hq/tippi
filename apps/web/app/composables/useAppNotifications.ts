import { askPhone, type NotificationPermission, phoneLink } from '@tippi/sdk';

/** The Mac app's handler for notifications (NotificationsBridge in the Swift shell). */
interface NotificationsHandler {
  postMessage(body: { kind: string; sessionId?: string }): Promise<unknown>;
}

function handler(): NotificationsHandler | undefined {
  const page = window as {
    webkit?: { messageHandlers?: { notifications?: NotificationsHandler } };
  };
  return page.webkit?.messageHandlers?.notifications;
}

async function ask(kind: string, sessionId?: string): Promise<unknown> {
  return handler()?.postMessage({ kind, sessionId });
}

function asPermission(reply: unknown): NotificationPermission {
  if (reply === 'granted' || reply === 'denied' || reply === 'undetermined') return reply;
  throw new Error('The Mac app sent an unexpected notification permission.');
}

/** The phone app knows by itself which chat is on screen, and opens what a notification is about. */
function onPhones(phone: NonNullable<ReturnType<typeof phoneLink>>) {
  return {
    available: true,
    // Undefined from an app that can't notify: there is nothing to ask the user.
    permission: () => askPhone(phone, 'permission'),
    requestPermission: () => askPhone(phone, 'request'),
    openSystemSettings: () => askPhone(phone, 'settings'),
    viewing: async () => undefined,
    left: async () => undefined,
    takeOpenPath: async () => undefined,
  };
}

/**
 * Notifications live in the app around the page. In a browser `available` is false and every call does
 * nothing.
 */
export function useAppNotifications() {
  const phone = phoneLink();
  if (phone) return onPhones(phone);
  return {
    available: handler() !== undefined,
    permission: async () => asPermission(await ask('permission')),
    requestPermission: async () => asPermission(await ask('request-permission')),
    openSystemSettings: () => ask('open-settings'),
    /** The chat on screen: no notification is shown for it while tippi is in front. */
    viewing: (sessionId: string) => ask('viewing', sessionId),
    /** That chat left the screen. Names it, since the next chat's page may have mounted first. */
    left: (sessionId: string) => ask('left', sessionId),
    /** Where a clicked notification wants to go, once. */
    takeOpenPath: async () => {
      const reply = await ask('take-open');
      return typeof reply === 'string' && reply.startsWith('/') ? reply : undefined;
    },
  };
}

/** The permission ask after the user's first message, shown in the chat under that message. */
export interface NotificationPrompt {
  messageId: string;
  state: 'asking' | 'allowed' | 'denied';
}

/** Asks right after the user's first message, never during onboarding. Once is enough. */
export function useNotificationAsk() {
  const notifications = useAppNotifications();
  const prompt = useNotificationPrompt();
  const toast = useToast();
  let hasAsked = false;

  useEngineEvents((event) => {
    if (event.type !== 'message' || event.message.author !== 'user') return;
    if (hasAsked || !notifications.available) return;
    hasAsked = true;
    const messageId = event.message.id;
    askForPermission(notifications, (state) => {
      prompt.value = { messageId, state };
    }).catch((error: unknown) =>
      toast.add({
        title: 'Couldn’t ask for notifications',
        description: errorMessage(error),
        color: 'error',
      }),
    );
  });
}

export const useNotificationPrompt = () =>
  useState<NotificationPrompt | undefined>('notification-prompt', () => undefined);

/** Ask the system when it hasn't been asked yet, and report each step for the chat to show. */
export async function askForPermission(
  app: Record<
    'permission' | 'requestPermission',
    () => Promise<NotificationPermission | undefined>
  >,
  show: (state: NotificationPrompt['state']) => void,
): Promise<void> {
  if ((await app.permission()) !== 'undetermined') return;
  show('asking');
  show((await app.requestPermission()) === 'granted' ? 'allowed' : 'denied');
}
