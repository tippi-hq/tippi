/** The Mac app's handler for notifications (NotificationsBridge in the Swift shell). */
interface NotificationsHandler {
  postMessage(body: { kind: string; sessionId?: string }): Promise<unknown>;
}

export type NotificationPermission = 'granted' | 'denied' | 'undetermined';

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

/** Notifications live in the Mac app, so elsewhere `available` is false and every call does nothing. */
export function useMacNotifications() {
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

export const useNotificationPrompt = () =>
  useState<NotificationPrompt | undefined>('notification-prompt', () => undefined);

/** Ask macOS when it hasn't been asked yet, and report each step for the chat to show. */
export async function askForPermission(
  mac: Pick<ReturnType<typeof useMacNotifications>, 'permission' | 'requestPermission'>,
  show: (state: NotificationPrompt['state']) => void,
): Promise<void> {
  if ((await mac.permission()) !== 'undetermined') return;
  show('asking');
  show((await mac.requestPermission()) === 'granted' ? 'allowed' : 'denied');
}
