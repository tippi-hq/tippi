import type { ContextMenuItem } from '@nuxt/ui';
import type { ChatActivity, Project, Session } from '@tippi/protocol';

interface ChatMenuActions {
  rename: () => void;
  move: () => void;
  setArchived: (archived: boolean) => void;
  remove: () => void;
}

/** What every menu of a chat offers, with deleting it in a group of its own. */
export function chatMenu(
  session: Pick<Session, 'archivedAt'>,
  { rename, move, setArchived, remove }: ChatMenuActions,
): ContextMenuItem[][] {
  return [
    [
      { label: 'Rename', icon: 'i-tabler-cursor-text', onSelect: rename },
      { label: 'Move to a project', icon: 'i-tabler-folder-share', onSelect: move },
      session.archivedAt === null
        ? { label: 'Archive', icon: 'i-tabler-archive', onSelect: () => setArchived(true) }
        : {
            label: 'Unarchive',
            icon: 'i-tabler-archive-off',
            onSelect: () => setArchived(false),
          },
    ],
    [{ label: 'Delete', icon: 'i-tabler-trash', color: 'error', onSelect: remove }],
  ];
}

/** Why a chat can't leave its project now, in words for the user; undefined when it can. */
export function whyNotMovable(
  from: Pick<Project, 'name' | 'archivedAt'> | undefined,
  activity: ChatActivity | undefined,
): string | undefined {
  if (from && from.archivedAt !== null) {
    return `${from.name} is archived. Unarchive it to move this chat.`;
  }
  if (activity === 'waiting') {
    return 'This chat is waiting for your answer. Once its reply is done, you can move it.';
  }
  if (activity === 'running') return 'Wait for the reply to finish, then move the chat.';
  return undefined;
}
