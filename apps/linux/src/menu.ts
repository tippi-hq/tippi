import type { BrowsersLine, RecentChat, RecentChatsLine } from '@tippi/protocol';

/** One line of tippi's menu. `action` is the app action it runs, with `target` as its text. */
export type MenuItem =
  { kind: 'separator' } | { kind: 'item'; label: string; action: string; target?: string };

export interface MenuState {
  chats: RecentChatsLine['chats'];
  browsers: BrowsersLine['projects'];
  update: { build: number; notesUrl: string } | null;
}

const separator: MenuItem = { kind: 'separator' };

const open = (label: string, path: string): MenuItem => ({
  kind: 'item',
  label,
  action: 'open-path',
  target: path,
});

/**
 * The tray's menu, and the window's: a new chat, the chats the engine lists, running browsers, a
 * waiting update and the app's own items.
 */
export function menuItems({ chats, browsers, update }: MenuState, now: number): MenuItem[] {
  const items: MenuItem[] = [open('New chat', '/')];
  if (chats.length > 0) {
    items.push(
      separator,
      ...chats.map((chat) => open(chatLabel(chat, now), `/chat/${chat.sessionId}`)),
    );
    for (const chat of chats) {
      if (chat.status !== 'running') continue;
      items.push({
        kind: 'item',
        label: `Stop “${shorten(chat.title)}”`,
        action: 'stop-chat',
        target: chat.sessionId,
      });
    }
  }
  if (browsers.length > 0) {
    items.push(separator);
    for (const { projectId, name } of browsers) {
      items.push(open(`Browser running · ${shorten(name)}`, `/projects/${projectId}`));
    }
    items.push({ kind: 'item', label: 'Stop the browser', action: 'stop-browsers' });
  }
  if (update) {
    items.push(
      separator,
      {
        kind: 'item',
        label: `Update ready: install build ${update.build}`,
        action: 'install-update',
      },
      { kind: 'item', label: 'Release notes', action: 'open-url', target: update.notesUrl },
    );
  }
  items.push(
    separator,
    { kind: 'item', label: 'Open tippi', action: 'show' },
    open('Settings', '/settings'),
    { kind: 'item', label: 'Quit tippi', action: 'quit' },
  );
  return items;
}

/** "Fix the invoice · Ada · Working · Searching the web" */
function chatLabel(chat: RecentChat, now: number): string {
  const detail = {
    waiting: ['Waiting on you', chat.step],
    running: ['Working', chat.step],
    unread: ['Unread', ago(chat.updatedAt, now)],
    idle: [ago(chat.updatedAt, now)],
  }[chat.status];
  return [shorten(chat.title), chat.agentName, ...detail].filter(Boolean).join(' · ');
}

const shorten = (text: string) => (text.length > 40 ? `${text.slice(0, 39).trimEnd()}…` : text);

function ago(then: number, now: number): string {
  const minutes = Math.max(0, Math.round((now - then) / 60_000));
  if (minutes < 1) return 'now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.round(hours / 24);
  return days === 1 ? 'yesterday' : `${days} days ago`;
}
